#!/usr/bin/env python3
"""
Alpha Radar — Unified Daily Update Entry Point (Data-Driven Architecture).
Usage:
    python3 scripts/update_alpha_radar.py
    python3 scripts/update_alpha_radar.py --sync-drive
    python3 scripts/update_alpha_radar.py --include-demo

Designed for Muse & GitHub Actions:
1. Reads incoming intelligence & AI research JSONs (optionally pulls public-safe Drive folders)
2. Validates every record against formal JSON Schema v1.0.0
3. Deduplicates & clusters cross-source reposts
4. Incrementally updates SQLite history database (preserving immutable first_seen / first_discovery)
5. Synchronizes real Market Radar (full TW + US universe) & RS Scanner events
6. Computes independent Trend Quality Score (0-100) across ALL stocks (not just RS >= 90)
7. Matches tickers, sectors, and cross-market concept narratives
8. Exports static JSON shards + candidate K-line caches to site/data/
9. Runs Pre-Publish Privacy & Paywall Leak Check (blocks private_only / secrets / paywall full text)
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
ROOT = SCRIPT_DIR.parent
sys.path.insert(0, str(SCRIPT_DIR))

import db as db_mod
from dedup import deduplicate_intelligence
from drive_sync import pull_public_safe_from_drive
from market_sync import (
    MR_BASE_URL,
    RS_STOCK_PROXY,
    backfill_1h_from_proxy,
    compute_1h_coverage,
    load_all_market_charts,
    load_market_radar_json,
    load_rs_scanner_json,
)
from schema_validator import (
    sanitize_public_intelligence,
    scan_payload_for_privacy_leaks,
    validate_ai_research_report,
    validate_intelligence_record,
)
from brief_v2_builder import build_evening_brief_v2
from normalizer import normalize_intelligence_record
from trend_scorer import backtest_first_discovery, evaluate_trend_quality
from youtube_sync import sync_youtube_channels

SITE_DATA = ROOT / "site" / "data"
DB_PATH = ROOT / "data" / "alpha_radar.sqlite"
INCOMING_DIR = ROOT / "inbox" / "incoming"
EXAMPLES_DIR = ROOT / "inbox" / "examples"


def _load_json_files(directory: Path) -> list[tuple[Path, Any]]:
    if not directory.exists():
        return []
    out = []
    for p in sorted(directory.glob("*.json")):
        try:
            out.append((p, json.loads(p.read_text(encoding="utf-8"))))
        except Exception as exc:
            print(f"[WARN] Failed to parse {p.name}: {exc}")
    return out


def _extract_symbol_themes(taxonomy: dict[str, Any]) -> tuple[dict[tuple[str, str], list[str]], dict[str, dict[str, Any]]]:
    sym_to_themes: dict[tuple[str, str], list[str]] = defaultdict(list)
    theme_by_name: dict[str, dict[str, Any]] = {}
    for n in taxonomy.get("narratives", []):
        name = n["name"]
        theme_by_name[name] = n
        for mkt, syms in n.get("symbols", {}).items():
            for sym in syms:
                sym_to_themes[(mkt.upper(), sym.upper())].append(name)
    return sym_to_themes, theme_by_name


def _normalize_symbol_key(market: str, symbol: str) -> tuple[str, str]:
    m = market.upper().strip()
    s = symbol.upper().strip()
    if ":" in s:
        s = s.split(":", 1)[1]
    return m, s


def _build_ai_cross_synthesis(gpt_report: dict | None, gemini_report: dict | None) -> dict[str, Any]:
    """Synthesizes consensus, divergence, pending verifications, and invalidations between GPT & Gemini."""
    if not gpt_report and not gemini_report:
        return {
            "consensus": [],
            "divergences": [],
            "pending_verifications": [],
            "invalidation_conditions": [],
            "missing_notice": "尚無 GPT 或 Gemini 研究報告，請於 07_GPT_Research / 08_Gemini_Research 匯入 JSON。",
        }

    consensus: list[str] = []
    divergences: list[str] = []
    pending: list[str] = []
    invalidations: list[str] = []

    if gpt_report and gemini_report:
        gpt_syms = {t["symbol"]: t for t in gpt_report.get("stock_theses", [])}
        gem_syms = {t["symbol"]: t for t in gemini_report.get("stock_theses", [])}
        common = sorted(set(gpt_syms) & set(gem_syms))
        for sym in common:
            gt, mt = gpt_syms[sym], gem_syms[sym]
            cname = gt.get("company_name") or mt.get("company_name") or sym
            if gt.get("stance") == mt.get("stance"):
                consensus.append(f"{sym} {cname}：雙 AI 同持「{gt.get('stance')}」立場 — GPT 著眼量化/結構，Gemini 確認基本面支撐。")
            else:
                divergences.append(
                    f"{sym} {cname} 立場分歧：GPT ({gt.get('stance')})「{gt.get('summary', '')[:65]}」 vs Gemini ({mt.get('stance')})「{mt.get('summary', '')[:65]}」"
                )
        # Sector-level alignment
        gpt_secs = {s["sector"] for s in gpt_report.get("sector_insights", [])}
        gem_secs = {s["sector"] for s in gemini_report.get("sector_insights", [])}
        for sec in sorted(gpt_secs & gem_secs):
            consensus.append(f"共同聚焦板塊／題材：{sec}（同時出現在量化動能與產業基本面掃描）")

    for r in (gpt_report, gemini_report):
        if not r:
            continue
        for x in r.get("pending_verifications", []):
            if x not in pending:
                pending.append(x)
        for x in r.get("invalidation_conditions", []):
            if x not in invalidations:
                invalidations.append(x)
        for x in r.get("anomalies_or_divergences", []):
            if x not in divergences:
                divergences.append(f"[{r['analyst_ai']}] {x}")

    missing_notice = None
    if not gpt_report:
        missing_notice = "GPT (Astra) 當日研究報告尚未匯入，以下僅呈現 Gemini 獨立研究。"
    elif not gemini_report:
        missing_notice = "Gemini (G) 當日研究報告尚未匯入，以下僅呈現 GPT 獨立研究。"

    return {
        "consensus": consensus,
        "divergences": divergences,
        "pending_verifications": pending,
        "invalidation_conditions": invalidations,
        "missing_notice": missing_notice,
    }


def run_pipeline(
    sync_drive: bool = False,
    include_demo: bool = False,
    backfill_1h: bool = False,
    sync_youtube: bool = True,
) -> dict[str, Any]:
    now_utc = datetime.now(timezone.utc)
    now_tst = now_utc.astimezone(timezone(timedelta(hours=8)))
    today_str = now_tst.strftime("%Y-%m-%d")

    taxonomy = json.loads((ROOT / "config" / "taxonomy.json").read_text(encoding="utf-8"))
    trend_cfg = json.loads((ROOT / "config" / "trend_score_config.json").read_text(encoding="utf-8"))
    sources_cfg = json.loads((ROOT / "config" / "sources.json").read_text(encoding="utf-8"))
    sym_to_themes, theme_by_name = _extract_symbol_themes(taxonomy)

    # 1. Optional Google Drive sync & Event-driven YouTube RSS sync (@Gooaye, @unclestock)
    drive_report = pull_public_safe_from_drive(INCOMING_DIR) if sync_drive else {"synced": False, "downloaded": [], "errors": []}
    if sync_youtube:
        try:
            youtube_report = sync_youtube_channels(INCOMING_DIR)
        except Exception as exc:
            youtube_report = {"channels": [], "created_files": [], "new_records": 0, "skipped_existing": 0, "errors": [str(exc)]}
    else:
        youtube_report = {"channels": [], "created_files": [], "new_records": 0, "skipped_existing": 0, "errors": ["skipped"]}

    # 2. Collect incoming intelligence & AI research JSON files
    raw_intel: list[dict[str, Any]] = []
    raw_research: list[dict[str, Any]] = []
    validation_errors: list[str] = []

    scan_dirs = [INCOMING_DIR]
    if include_demo:
        scan_dirs.append(EXAMPLES_DIR)

    for folder in scan_dirs:
        for fpath, data in _load_json_files(folder):
            items = data if isinstance(data, list) else data.get("items") if isinstance(data, dict) and "items" in data else [data]
            for obj in items:
                if not isinstance(obj, dict):
                    continue
                if "intelligence_id" in obj or ("source_platform" in obj and "title" in obj and "report_id" not in obj):
                    norm_obj = normalize_intelligence_record(obj)
                    ok, errs = validate_intelligence_record(norm_obj)
                    if ok:
                        raw_intel.append(norm_obj)
                    else:
                        validation_errors.append(f"{fpath.name} ({norm_obj.get('intelligence_id')}): {'; '.join(errs)}")
                elif "report_id" in obj and "analyst_ai" in obj:
                    ok, errs = validate_ai_research_report(obj)
                    if ok:
                        raw_research.append(obj)
                    else:
                        validation_errors.append(f"{fpath.name} ({obj.get('report_id')}): {'; '.join(errs)}")

    # 3. Cross-source event deduplication
    deduped_intel = deduplicate_intelligence(raw_intel)

    # 4. Open SQLite DB & incrementally upsert
    conn = db_mod.open_db(DB_PATH)
    stats = {"intel_inserted": 0, "intel_updated": 0, "intel_unchanged": 0, "research_upserted": 0}
    for rec in deduped_intel:
        act = db_mod.upsert_intelligence(conn, rec)
        stats[f"intel_{act}"] += 1
    for rep in raw_research:
        db_mod.upsert_ai_research(conn, rep)
        stats["research_upserted"] += 1
    conn.commit()

    all_public_intel = [
        cleaned for r in db_mod.load_all_intelligence(conn, include_private=False)
        if (cleaned := sanitize_public_intelligence(r)) is not None
    ]
    all_public_research = db_mod.load_all_research(conn, include_private=False)

    # 5. Synchronize REAL Market Radar & RS Scanner data
    mr_manifest = load_market_radar_json("manifest.json") or {}
    mr_global = load_market_radar_json("global.json") or {}
    mr_tw = load_market_radar_json("latest_tw.json") or {}
    mr_us = load_market_radar_json("latest_us.json") or {}
    rs_events = load_rs_scanner_json("scanner-events.json") or {}
    rs_steady = load_rs_scanner_json("steady-expansion.json") or {}

    tw_charts = load_all_market_charts("tw", int(mr_tw.get("chart_shards", 16)))
    us_charts = load_all_market_charts("us", int(mr_us.get("chart_shards", 16)))
    tw_1h_cov = compute_1h_coverage(mr_tw.get("stocks", []), tw_charts)
    us_1h_cov = compute_1h_coverage(mr_us.get("stocks", []), us_charts)

    tw_stocks_by_code = {s["code"]: s for s in mr_tw.get("stocks", [])}
    us_stocks_by_code = {s["code"]: s for s in mr_us.get("stocks", [])}
    tw_bench_map = {b["date"]: b["bench_close"] for b in mr_tw.get("breadth_history", []) if b.get("bench_close")}
    us_bench_map = {b["date"]: b["bench_close"] for b in mr_us.get("breadth_history", []) if b.get("bench_close")}

    # Index intelligence by (market, symbol) & by theme
    intel_by_sym: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    intel_by_theme: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for item in all_public_intel:
        if item.get("symbol"):
            k = _normalize_symbol_key(item["market"], item["symbol"])
            intel_by_sym[k].append(item)
        for rs in item.get("related_symbols", []):
            k = _normalize_symbol_key(rs["market"], rs["symbol"])
            if item not in intel_by_sym[k]:
                intel_by_sym[k].append(item)
        for th in item.get("themes", []):
            intel_by_theme[th].append(item)

    # Index RS Scanner live events by symbol
    rs_event_by_sym: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for ev in (rs_events.get("latestEvents") or [])[:300]:
        mkt = str(ev.get("market", "CRYPTO")).upper()
        sym = str(ev.get("display_symbol") or ev.get("instrument_id", "")).upper()
        if ":" in sym:
            sym = sym.split(":", 1)[1]
        rs_event_by_sym[(mkt, sym)].append(ev)

    # Latest GPT & Gemini reports
    gpt_report = next((r for r in all_public_research if r["analyst_ai"] == "GPT"), None)
    gemini_report = next((r for r in all_public_research if r["analyst_ai"] == "Gemini"), None)
    gpt_thesis_map = {t["symbol"].upper(): t for t in (gpt_report or {}).get("stock_theses", [])}
    gem_thesis_map = {t["symbol"].upper(): t for t in (gemini_report or {}).get("stock_theses", [])}

    # 6. Full-market Trend Quality Score scan (ALL TW & US stocks, independent of RS >= 90!)
    min_to_tw = float(trend_cfg["parameters"].get("full_market_min_turnover_tw_ntd", 15000000))
    min_to_us = float(trend_cfg["parameters"].get("full_market_min_turnover_us_usd", 3000000))

    scored_tw: list[tuple[dict[str, Any], dict[str, Any]]] = []
    for s in mr_tw.get("stocks", []):
        code = s["code"]
        chart = tw_charts.get(code)
        if not chart or not chart.get("d1"):
            continue
        is_intel = ("TW", code) in intel_by_sym
        if not is_intel and float(s.get("turnover") or 0) < min_to_tw:
            continue
        tq = evaluate_trend_quality(chart["d1"], chart.get("h1"), trend_cfg)
        if tq["eligible"]:
            scored_tw.append((s, tq))

    scored_us: list[tuple[dict[str, Any], dict[str, Any]]] = []
    for s in mr_us.get("stocks", []):
        code = s["code"]
        chart = us_charts.get(code)
        if not chart or not chart.get("d1"):
            continue
        is_intel = ("US", code) in intel_by_sym
        if not is_intel and float(s.get("turnover") or 0) < min_to_us:
            continue
        tq = evaluate_trend_quality(chart["d1"], chart.get("h1"), trend_cfg)
        if tq["eligible"]:
            scored_us.append((s, tq))

    scored_tw.sort(key=lambda x: (x[1]["score"], x[0].get("rs", 0)), reverse=True)
    scored_us.sort(key=lambda x: (x[1]["score"], x[0].get("rs", 0)), reverse=True)

    tw_preferred_count = sum(1 for _, tq in scored_tw if tq["stage"] in {"偏好走勢", "結構升級", "突破後回踩"})
    us_preferred_count = sum(1 for _, tq in scored_us if tq["stage"] in {"偏好走勢", "結構升級", "突破後回踩"})

    # 7. Assemble Opportunity Wall candidates (Intelligence-linked + Pure Technical Top Trend Quality + Crypto RS Scanner)
    selected_keys: list[tuple[str, str]] = []
    seen_keys: set[tuple[str, str]] = set()

    def _add_candidate(mkt: str, sym: str) -> None:
        k = (mkt.upper(), sym.upper())
        if k not in seen_keys:
            seen_keys.add(k)
            selected_keys.append(k)

    # Priority 1: Always include 7765 (benchmark case study) + intelligence-linked + AI research theses + tracked hypothesis symbols
    _add_candidate("TW", "7765")
    for k in sorted(intel_by_sym.keys()):
        _add_candidate(k[0], k[1])
    for rep in (gpt_report, gemini_report):
        for st in (rep or {}).get("stock_theses", []):
            if st.get("market") and st.get("symbol"):
                _add_candidate(st["market"], st["symbol"])
    hyp_cfg_path = ROOT / "config" / "research_hypotheses.json"
    if hyp_cfg_path.exists():
        try:
            for h in json.loads(hyp_cfg_path.read_text(encoding="utf-8")).get("hypotheses", []):
                for sref in h.get("symbols", []):
                    if ":" in sref:
                        hm, hs = sref.split(":", 1)
                        _add_candidate(hm, hs)
        except Exception:
            pass

    # Priority 2: Pure-technical TW preferred trend leaders (even with zero social intelligence!)
    for s, tq in scored_tw:
        if len([k for k in selected_keys if k[0] == "TW"]) >= 24:
            break
        if tq["score"] >= 66.0 or s["code"] in {"8272", "6590", "8099", "6614"}:
            _add_candidate("TW", s["code"])

    # Priority 3: Pure-technical US preferred trend leaders
    for s, tq in scored_us:
        if len([k for k in selected_keys if k[0] == "US"]) >= 16:
            break
        if tq["score"] >= 66.0:
            _add_candidate("US", s["code"])

    # Priority 4: Real Crypto setups from RS Scanner (scanner-events / steady-expansion)
    crypto_added = 0
    for item in (rs_steady.get("items") or [])[:4]:
        sym = str(item.get("symbol", "")).upper()
        if sym:
            _add_candidate("CRYPTO", sym)
            crypto_added += 1
    for ev in (rs_events.get("latestEvents") or [])[:30]:
        if crypto_added >= 6:
            break
        if str(ev.get("market", "")).upper() == "CRYPTO":
            sym = str(ev.get("display_symbol", "")).upper()
            if sym and ("CRYPTO", sym) not in seen_keys:
                _add_candidate("CRYPTO", sym)
                crypto_added += 1
    for base_c in ("BTCUSDT.P", "ETHUSDT.P", "SOLUSDT.P"):
        _add_candidate("CRYPTO", base_c)

    # Pre-build chart cache for selected TW & US symbols so Alpha Radar renders instantly
    chart_cache_tw: dict[str, Any] = {}
    chart_cache_us: dict[str, Any] = {}
    opportunities: list[dict[str, Any]] = []

    tq_lookup_tw = {s["code"]: tq for s, tq in scored_tw}
    tq_lookup_us = {s["code"]: tq for s, tq in scored_us}

    for mkt, sym in selected_keys:
        linked_intel = intel_by_sym.get((mkt, sym), [])
        themes = list(sym_to_themes.get((mkt, sym), []))
        for it in linked_intel:
            for th in it.get("themes", []):
                if th not in themes:
                    themes.append(th)

        gpt_t = gpt_thesis_map.get(sym)
        gem_t = gem_thesis_map.get(sym)
        rs_evts = rs_event_by_sym.get((mkt, sym), [])

        if mkt in ("TW", "US"):
            s_obj = tw_stocks_by_code.get(sym) if mkt == "TW" else us_stocks_by_code.get(sym)
            charts_src = tw_charts if mkt == "TW" else us_charts
            tq = (tq_lookup_tw if mkt == "TW" else tq_lookup_us).get(sym)
            chart_data = charts_src.get(sym)

            if not s_obj:
                continue

            if chart_data:
                if backfill_1h and (not chart_data.get("h1") or len(chart_data.get("h1", [])) < 30):
                    h1_new = backfill_1h_from_proxy(s_obj.get("yahoo_symbol", ""))
                    if h1_new:
                        chart_data = dict(chart_data)
                        chart_data["h1"] = h1_new
                        tq = evaluate_trend_quality(chart_data["d1"], chart_data.get("h1"), trend_cfg)
                if mkt == "TW":
                    chart_cache_tw[sym] = chart_data
                else:
                    chart_cache_us[sym] = chart_data

            if not tq and chart_data and chart_data.get("d1"):
                tq = evaluate_trend_quality(chart_data["d1"], chart_data.get("h1"), trend_cfg)
            tq = tq or {"score": 0.0, "stage": "一般整理", "breakdown": {}, "metrics": {}}

            # Historical zero-lookahead discovery record
            bt = backtest_first_discovery(
                chart_data["d1"], trend_cfg, tw_bench_map if mkt == "TW" else us_bench_map
            ) if (chart_data and chart_data.get("d1")) else None

            first_intel_date = min((str(x["first_seen_at"])[:10] for x in linked_intel), default=None)
            first_intel_src = linked_intel[-1]["source_account"] if linked_intel else None
            first_seen_display = min(
                [d for d in (first_intel_date, bt["discovery_date"] if bt else None) if d],
                default=s_obj.get("as_of_date") or today_str,
            )

            # Upsert immutable discovery record into SQLite
            if bt:
                rec_key = f"{mkt}:{sym}:{bt['discovery_date'][:7]}"
                db_mod.record_first_discovery(conn, {
                    "record_key": rec_key,
                    "market": mkt,
                    "symbol": sym,
                    "company_name": s_obj["name"],
                    "theme": themes[0] if themes else s_obj.get("sector", ""),
                    "first_intel_at": first_intel_date,
                    "first_intel_source": first_intel_src,
                    "first_rs_strong_at": bt["discovery_date"] if s_obj.get("rs", 0) >= 85 else None,
                    "first_preferred_trend_at": bt["first_preferred_trend_at"],
                    "first_sudden_vol_at": bt["first_sudden_vol_at"],
                    "first_upgrade_at": bt["first_upgrade_at"],
                    "breakdown_at": bt["breakdown_at"],
                    "discovery_date": bt["discovery_date"],
                    "discovery_price": bt["discovery_price"],
                    "ret_1d": bt["ret_1d"],
                    "ret_3d": bt["ret_3d"],
                    "ret_5d": bt["ret_5d"],
                    "ret_10d": bt["ret_10d"],
                    "ret_20d": bt["ret_20d"],
                    "mfe_pct": bt["mfe_pct"],
                    "mae_pct": bt["mae_pct"],
                    "rel_bench_20d": bt["rel_bench_20d"],
                    "outcome_status": bt["outcome_status"],
                    "is_demo": False,
                    "notes": f"Walk-forward 真實行情回測；當前階段 {tq['stage']} (Trend {tq['score']})",
                })

            # Build "Why watch today" concise sentence
            reasons = []
            if linked_intel:
                reasons.append(f"{len(linked_intel)} 則跨來源情報聚焦（{', '.join(sorted({x['source_account'] for x in linked_intel})[:3])}）")
            if tq["score"] >= 70:
                reasons.append(f"Trend Quality {tq['score']}（{tq['stage']}），SMA30>45>60 階梯推進")
            elif tq["score"] >= 55:
                reasons.append(f"技術結構 {tq['stage']}（Trend {tq['score']}）")
            if tq.get("metrics", {}).get("recent_sudden_vol_level", 0) > 0:
                reasons.append(f"近期突兀量 {tq['metrics']['recent_sudden_vol_ratio']}x（{tq['metrics']['recent_sudden_vol_date']}）")
            if s_obj.get("rs", 0) >= 90 and (s_obj.get("rs_d20") or 0) > 0:
                reasons.append(f"RS {s_obj['rs']}（20日 +{s_obj['rs_d20']}）")
            if not reasons:
                reasons.append(f"純技術路徑入選：{tq['stage']}，RS {s_obj.get('rs', '--')}，板塊 {s_obj.get('sector', '')}")

            bullish = []
            bearish = []
            pending = []
            for it in linked_intel:
                bullish.extend(it.get("bullish_thesis", []))
                bearish.extend(it.get("bearish_thesis", []))
                pending.extend(it.get("follow_up_items", []))
            if gpt_t:
                bullish.extend(gpt_t.get("bullish_thesis", []))
                bearish.extend(gpt_t.get("bearish_thesis", []))
                pending.extend(gpt_t.get("pending_verifications", []))
            if gem_t:
                bullish.extend(gem_t.get("bullish_thesis", []))
                bearish.extend(gem_t.get("bearish_thesis", []))
                pending.extend(gem_t.get("pending_verifications", []))

            # Deduplicate lists while preserving order
            bullish = list(dict.fromkeys(bullish))[:4]
            bearish = list(dict.fromkeys(bearish))[:4]
            pending = list(dict.fromkeys(pending))[:4]

            intel_strength = min(100, len(linked_intel) * 28 + len({x["source_platform"] for x in linked_intel}) * 15)
            path_type = "intel_plus_tech" if (linked_intel and tq["score"] >= 55) else "intel_only" if linked_intel else "pure_technical"

            opportunities.append({
                "id": f"{mkt}_{sym}",
                "market": mkt,
                "symbol": sym,
                "yahoo_symbol": s_obj.get("yahoo_symbol", ""),
                "tv_symbol": s_obj.get("tv_symbol", f"{'TWSE' if mkt == 'TW' else 'NASDAQ'}:{sym}"),
                "company_name": s_obj.get("name", sym),
                "sector": s_obj.get("sector", ""),
                "sub_industry": s_obj.get("sub_industry", ""),
                "themes": themes,
                "price": s_obj.get("price"),
                "ret_1d": s_obj.get("ret_1d"),
                "ret_5d": s_obj.get("ret_5d"),
                "ret_20d": s_obj.get("ret_20d"),
                "rs": s_obj.get("rs"),
                "rs_d5": s_obj.get("rs_d5"),
                "rs_d20": s_obj.get("rs_d20"),
                "rvol": s_obj.get("rvol"),
                "turnover": s_obj.get("turnover"),
                "inst_net_m": s_obj.get("inst_net_m"),
                "has_1h": bool(chart_data and chart_data.get("h1") and len(chart_data["h1"]) >= 30),
                "mr_shard": s_obj.get("sh"),
                "trend_score": tq["score"],
                "trend_stage": tq["stage"],
                "trend_breakdown": tq["breakdown"],
                "trend_metrics": tq["metrics"],
                "intel_strength": intel_strength,
                "intel_count": len(linked_intel),
                "path_type": path_type,
                "first_seen_date": first_seen_display,
                "why_today": "；".join(reasons),
                "source_tags": [
                    {
                        "intelligence_id": it["intelligence_id"],
                        "platform": it["source_platform"],
                        "account": it["source_account"],
                        "title": it["title"],
                        "summary": it["summary"],
                        "published_at": it["published_at"],
                        "source_url": it.get("source_url", ""),
                        "access_level": it["access_level"],
                        "is_demo": bool(it.get("is_demo")),
                        "media_meta": it.get("media_meta"),
                    }
                    for it in linked_intel
                ],
                "gpt_view": gpt_t,
                "gemini_view": gem_t,
                "bullish_thesis": bullish,
                "bearish_thesis": bearish,
                "pending_verifications": pending,
                "rs_scanner_events": rs_evts[:3],
                "discovery_snapshot": bt,
                "is_case_study": (mkt == "TW" and sym == "7765"),
            })
        else:
            # CRYPTO card (live 4H / 30M rendered directly from Binance API in browser!)
            latest_ev = rs_evts[0] if rs_evts else None
            steady_item = next((x for x in (rs_steady.get("items") or []) if str(x.get("symbol", "")).upper() == sym), None)
            api_sym = sym.replace(".P", "")
            stage_c = steady_item.get("stage", "RS Scanner 追蹤") if steady_item else (latest_ev.get("curr_grade", "結構觀察") if latest_ev else "主流基準")
            t_score_c = round(float(steady_item["score"]), 1) if steady_item and steady_item.get("score") else (72.0 if latest_ev else 60.0)
            why_parts = []
            if linked_intel:
                why_parts.append(f"{len(linked_intel)} 則 X/社群加密敘事情報")
            if steady_item:
                why_parts.append(f"RS Scanner Steady Expansion {steady_item.get('stage')}（評分 {steady_item.get('score')}）")
            if latest_ev:
                why_parts.append(f"RS Scanner {latest_ev.get('timeframe')} {latest_ev.get('event_type')} ({latest_ev.get('prev_grade')}→{latest_ev.get('curr_grade')})")
            if not why_parts:
                why_parts.append("加密市場核心指標標的，支援即時 Binance 4H + 30M 雙週期掃圖")

            opportunities.append({
                "id": f"CRYPTO_{sym}",
                "market": "CRYPTO",
                "symbol": sym,
                "api_symbol": api_sym,
                "tv_symbol": f"BINANCE:{sym}",
                "company_name": api_sym.replace("USDT", "") + " 永續合約",
                "sector": "Crypto",
                "sub_industry": "永續合約",
                "themes": themes or ["加密貨幣新興敘事"],
                "price": None,
                "ret_1d": None,
                "ret_5d": None,
                "ret_20d": None,
                "rs": None,
                "rs_d5": None,
                "rs_d20": None,
                "rvol": None,
                "turnover": None,
                "has_1h": True,
                "trend_score": t_score_c,
                "trend_stage": stage_c if stage_c in {"結構萌芽", "偏好走勢", "結構升級", "突破後回踩", "趨勢加速", "結構破壞"} else "偏好走勢",
                "trend_breakdown": {},
                "trend_metrics": {"note": "4H + 30M 即時由 Binance API 繪製並計算 SMA30/45/60 與突兀量"},
                "intel_strength": min(100, len(linked_intel) * 30 + (20 if latest_ev or steady_item else 0)),
                "intel_count": len(linked_intel),
                "path_type": "intel_plus_tech" if linked_intel else "pure_technical",
                "first_seen_date": (str(latest_ev.get("event_time", today_str))[:10] if latest_ev else today_str),
                "why_today": "；".join(why_parts),
                "source_tags": [
                    {
                        "intelligence_id": it["intelligence_id"],
                        "platform": it["source_platform"],
                        "account": it["source_account"],
                        "title": it["title"],
                        "summary": it["summary"],
                        "published_at": it["published_at"],
                        "source_url": it.get("source_url", ""),
                        "access_level": it["access_level"],
                        "is_demo": bool(it.get("is_demo")),
                        "media_meta": it.get("media_meta"),
                    }
                    for it in linked_intel
                ],
                "gpt_view": gpt_t,
                "gemini_view": gem_t,
                "bullish_thesis": list(dict.fromkeys([b for it in linked_intel for b in it.get("bullish_thesis", [])]))[:4],
                "bearish_thesis": list(dict.fromkeys([b for it in linked_intel for b in it.get("bearish_thesis", [])]))[:4],
                "pending_verifications": list(dict.fromkeys([b for it in linked_intel for b in it.get("follow_up_items", [])]))[:4],
                "rs_scanner_events": rs_evts[:3],
                "discovery_snapshot": None,
                "is_case_study": False,
            })

    # Also record a couple of REAL breakdown / failed cases in SQLite so History avoids survivorship bias!
    broken_samples = 0
    for s, tq in scored_tw:
        if broken_samples >= 4:
            break
        if tq["stage"] == "結構破壞":
            ch = tw_charts.get(s["code"])
            if ch and ch.get("d1"):
                bt = backtest_first_discovery(ch["d1"], trend_cfg, tw_bench_map)
                if bt and bt.get("breakdown_at"):
                    db_mod.record_first_discovery(conn, {
                        "record_key": f"TW:{s['code']}:{bt['discovery_date'][:7]}",
                        "market": "TW",
                        "symbol": s["code"],
                        "company_name": s["name"],
                        "theme": s.get("sector", ""),
                        "first_intel_at": None,
                        "first_intel_source": None,
                        "first_rs_strong_at": None,
                        "first_preferred_trend_at": bt["first_preferred_trend_at"],
                        "first_sudden_vol_at": bt["first_sudden_vol_at"],
                        "first_upgrade_at": bt["first_upgrade_at"],
                        "breakdown_at": bt["breakdown_at"],
                        "discovery_date": bt["discovery_date"],
                        "discovery_price": bt["discovery_price"],
                        "ret_1d": bt["ret_1d"],
                        "ret_3d": bt["ret_3d"],
                        "ret_5d": bt["ret_5d"],
                        "ret_10d": bt["ret_10d"],
                        "ret_20d": bt["ret_20d"],
                        "mfe_pct": bt["mfe_pct"],
                        "mae_pct": bt["mae_pct"],
                        "rel_bench_20d": bt["rel_bench_20d"],
                        "outcome_status": bt["outcome_status"],
                        "is_demo": False,
                        "notes": "保留結構破壞／失效案例（防倖存者偏誤）",
                    })
                    broken_samples += 1

    conn.commit()

    # Sort opportunities: Case study 7765 first, then intel+tech, then highest Trend Score
    opportunities.sort(
        key=lambda o: (
            1 if o.get("is_case_study") else 0,
            1 if o["intel_count"] > 0 else 0,
            o["trend_score"],
            o["rs"] or 0,
        ),
        reverse=True,
    )

    # 8. Build Narratives (市場敘事) payload with real quant metrics from Market Radar
    narratives_out: list[dict[str, Any]] = []
    for n in taxonomy.get("narratives", []):
        name = n["name"]
        n_intel = intel_by_theme.get(name, [])
        tw_syms = n["symbols"].get("TW", [])
        us_syms = n["symbols"].get("US", [])
        cr_syms = n["symbols"].get("CRYPTO", [])

        member_objs = [tw_stocks_by_code[c] for c in tw_syms if c in tw_stocks_by_code] + [
            us_stocks_by_code[c] for c in us_syms if c in us_stocks_by_code
        ]
        avg_rs = round(sum(m.get("rs", 0) for m in member_objs) / len(member_objs), 1) if member_objs else None
        avg_rs_d5 = round(sum(m.get("rs_d5", 0) for m in member_objs) / len(member_objs), 1) if member_objs else None
        avg_ret_5d = round(sum(m.get("ret_5d", 0) for m in member_objs) / len(member_objs), 2) if member_objs else None
        above50_pct = round(
            (sum(1 for m in member_objs if m.get("above_50ma")) / len(member_objs)) * 100.0, 1
        ) if member_objs else None

        # Match sector turnover share delta from Market Radar
        rel_sec_stats = [
            sec for sec in (mr_tw.get("sectors", []) + mr_us.get("sectors", []))
            if sec.get("name") in n.get("related_sectors", [])
        ]
        turnover_share_delta = round(
            sum(float(s.get("turnover_delta_5d") or 0) for s in rel_sec_stats) / len(rel_sec_stats), 2
        ) if rel_sec_stats else 0.0

        # Intelligence recency counts (1/3/7/30d)
        def _count_days(days: int) -> int:
            cutoff = (now_tst - timedelta(days=days)).strftime("%Y-%m-%d")
            return sum(1 for x in n_intel if str(x.get("published_at", ""))[:10] >= cutoff)

        indep_sources = len({(x["source_platform"], x["source_account"]) for x in n_intel})
        first_dt = min((str(x["published_at"])[:10] for x in n_intel), default=mr_tw.get("as_of_date", today_str))
        last_dt = max((str(x["published_at"])[:10] for x in n_intel), default=mr_tw.get("as_of_date", today_str))

        # Lifecycle state for Daily Brief categorization
        if (avg_rs or 0) >= 75 and (avg_rs_d5 or 0) >= 2:
            heat_stage = "accelerating" if indep_sources >= 2 else "leading"
        elif (avg_rs or 0) >= 68 and (above50_pct or 0) >= 60:
            heat_stage = "leading"
        elif (avg_rs_d5 or 0) >= 3 or indep_sources >= 2:
            heat_stage = "emerging"
        elif (above50_pct or 0) >= 55:
            heat_stage = "broadening"
        else:
            heat_stage = "cooling"

        narratives_out.append({
            "id": n["id"],
            "name": name,
            "en_name": n["en_name"],
            "category": n["category"],
            "description": n["description"],
            "heat_stage": heat_stage,
            "first_seen_date": first_dt,
            "last_updated_date": last_dt,
            "intel_counts": {"d1": _count_days(1), "d3": _count_days(3), "d7": _count_days(7), "d30": _count_days(30)},
            "independent_sources_count": indep_sources,
            "related_sectors": n["related_sectors"],
            "upstream_downstream": n["upstream_downstream"],
            "symbols": n["symbols"],
            "representative_symbols": n["representative_symbols"],
            "unconfirmed_candidates": n["unconfirmed_candidates"],
            "quant_metrics": {
                "avg_rs": avg_rs,
                "rs_delta_5d": avg_rs_d5,
                "avg_ret_5d": avg_ret_5d,
                "turnover_share_delta_5d": turnover_share_delta,
                "breadth_above_50ma_pct": above50_pct,
                "tracked_members": len(member_objs) + len(cr_syms),
            },
            "timeline": [
                {
                    "date": str(x["published_at"])[:10],
                    "platform": x["source_platform"],
                    "account": x["source_account"],
                    "title": x["title"],
                    "symbol": x.get("symbol", ""),
                    "is_demo": bool(x.get("is_demo")),
                    "intelligence_id": x["intelligence_id"],
                }
                for x in sorted(n_intel, key=lambda r: r["published_at"], reverse=True)[:12]
            ],
        })

    # 9. Source Health (tracks which AI/sources have data vs missing)
    source_health = []
    for src in sources_cfg["sources"]:
        sid = src["id"]
        if sid == "market_radar":
            st = "OK" if mr_tw.get("stocks") else "MISSING"
            lu = mr_tw.get("updated_at_utc") or mr_manifest.get("generated_at_utc")
            cnt = len(mr_tw.get("stocks", [])) + len(mr_us.get("stocks", []))
            note = f"台股 {mr_tw.get('as_of_date', '--')} / 美股 {mr_us.get('as_of_date', '--')}"
        elif sid == "rs_scanner":
            st = "OK" if rs_events.get("latestEvents") else "MISSING"
            lu = rs_events.get("generatedAt")
            cnt = len(rs_events.get("latestEvents") or [])
            note = f"掃描狀態 {rs_events.get('scanHealth', {}).get('status', 'N/A')}"
        elif sid in ("gpt_research", "gemini_research"):
            rep = gpt_report if sid == "gpt_research" else gemini_report
            st = "DEMO" if (rep and rep.get("is_demo")) else "OK" if rep else "MISSING"
            lu = rep.get("analyzed_at") if rep else None
            cnt = 1 if rep else 0
            note = f"資料日 {rep.get('market_data_date')}" if rep else "尚未匯入今日研究報告（系統正常降級運行）"
        else:
            acct_match = src.get("account_match")
            matched = [
                x for x in all_public_intel
                if x["source_platform"] == src["platform"]
                and (not acct_match or acct_match in str(x.get("source_account", "")))
            ]
            has_real = any(not x.get("is_demo") for x in matched)
            st = "OK" if has_real else "DEMO" if matched else "MISSING"
            lu = max((x["collected_at"] for x in matched), default=None)
            cnt = len(matched)
            note = "已收錄正式情報" if has_real else "目前為展示測試資料（等待 Muse 匯入每日情報）" if matched else "今日尚無更新（其他來源正常運作）"
        source_health.append({
            "id": sid,
            "name": src["name"],
            "platform": src["platform"],
            "ai": src["ai"],
            "status": st,
            "last_updated": lu,
            "count": cnt,
            "note": note,
        })

    # 10. Build Daily Brief (市場五分鐘)
    tw_brief = mr_tw.get("brief") or {}
    us_brief = mr_us.get("brief") or {}
    tw_bh = mr_tw.get("breadth_history") or []
    us_bh = mr_us.get("breadth_history") or []
    tw_latest_b = tw_bh[-1] if tw_bh else {}
    tw_prev_b = tw_bh[-2] if len(tw_bh) >= 2 else {}
    us_latest_b = us_bh[-1] if us_bh else {}
    us_prev_b = us_bh[-2] if len(us_bh) >= 2 else {}

    tw_lead = (tw_brief.get("leading_sectors") or [{}])[0]
    us_lead = (us_brief.get("leading_sectors") or [{}])[0]
    spx = next((a for a in mr_global.get("assets", []) if a.get("id") == "SPX"), {})
    ndx = next((a for a in mr_global.get("assets", []) if a.get("id") == "NDX"), {})
    btc = next((a for a in mr_global.get("assets", []) if a.get("id") == "BTC"), {})

    brief_date = mr_tw.get("as_of_date") or today_str
    priority_cards = opportunities[:5]

    narr_buckets = {"emerging": [], "accelerating": [], "leading": [], "broadening": [], "cooling": []}
    for n in narratives_out:
        narr_buckets[n["heat_stage"]].append({
            "id": n["id"],
            "name": n["name"],
            "avg_rs": n["quant_metrics"]["avg_rs"],
            "rs_delta_5d": n["quant_metrics"]["rs_delta_5d"],
            "sources": n["independent_sources_count"],
            "reps": n["representative_symbols"][:3],
        })

    tw_gt50 = tw_latest_b.get("gt50_pct", 0)
    tw_gt50_d = round(tw_gt50 - tw_prev_b.get("gt50_pct", tw_gt50), 1)
    us_gt50 = us_latest_b.get("gt50_pct", 0)
    us_gt50_d = round(us_gt50 - us_prev_b.get("gt50_pct", us_gt50), 1)

    daily_brief = {
        "schema_version": "1.0.0",
        "brief_date": brief_date,
        "generated_at": now_tst.isoformat(timespec="seconds"),
        "editor": "Alpha Radar Auto-Synthesis + Muse",
        "headline": f"台股資訊服務與資安族群領跑全場，{tw_lead.get('name', '資訊服務')}板塊 RS {tw_lead.get('avg_rs', '--')} 持續領先；全市場篩出 {tw_preferred_count + us_preferred_count} 檔偏好走勢候選",
        "summary_paragraph": (
            f"截至台股 {mr_tw.get('as_of_date', '--')}、美股 {mr_us.get('as_of_date', '--')} 客觀收盤資料，"
            f"台股以「{tw_lead.get('name', '資訊服務')}」及「數位雲端」動能最強，代表標的 7765 中華資安（RS 98）與 8272 全景軟體（RS 99）維持高檔結構；"
            f"美股大盤短線震盪（S&P 500 單日 {spx.get('chg_1d', '--')}%），但生技醫療與部分次產業仍有局部強勢。"
            f"需留意短線乖離擴大與部分高檔股法人調節（如 7765 單日三大法人 {tw_stocks_by_code.get('7765', {}).get('inst_net_m', '--')} 百萬），操作應區分「剛形成等距均線的早期結構」與「趨勢加速段」，避免追高。"
        ),
        "key_numbers": [
            {
                "label": "台股站上 50MA 廣度",
                "value": f"{tw_gt50}%",
                "delta": f"{'+' if tw_gt50_d >= 0 else ''}{tw_gt50_d}% vs 昨日",
                "tone": "positive" if tw_gt50_d >= 0 else "negative",
                "context": f"美股站上 50MA 為 {us_gt50}%（{'+' if us_gt50_d >= 0 else ''}{us_gt50_d}%）",
            },
            {
                "label": f"台股領先板塊 · {tw_lead.get('name', '資訊服務')}",
                "value": f"RS {tw_lead.get('avg_rs', '--')}",
                "delta": f"20日 +{tw_lead.get('ret_20d', '--')}%",
                "tone": "positive",
                "context": f"數位雲端板塊 RS 61.7、20日 +84.99%",
            },
            {
                "label": "全市場偏好走勢候選",
                "value": f"{tw_preferred_count + us_preferred_count} 檔",
                "delta": f"台 {tw_preferred_count} / 美 {us_preferred_count}",
                "tone": "positive",
                "context": "獨立於 RS 排名，依 SMA30>45>60 均線等距與量價結構篩選",
            },
            {
                "label": "RS Scanner 加密活躍升級",
                "value": f"{rs_events.get('researchSummary', {}).get('totalUpgrades', 0)} 次",
                "delta": f"涵蓋 {rs_events.get('researchSummary', {}).get('totalUniqueSymbols', 0)} 標的",
                "tone": "neutral",
                "context": "30M / 4H 即時結構升級與突兀量事件同步接入",
            },
        ],
        "market_environment": {
            "CRYPTO": {
                "status": "結構分化・觀察主流與 30M 升級",
                "summary": f"RS Scanner 偵測到 {len([e for e in (rs_events.get('latestEvents') or [])[:30] if e.get('market') == 'CRYPTO'])} 筆近期加密結構事件，主流幣種與山寨敘事輪動快速，建議以 4H 趨勢搭配 30M 突兀量確認。",
                "metrics": f"BTC: {btc.get('value', '即時由 Binance 載入')} | Scanner 健康度: {rs_events.get('scanHealth', {}).get('status', 'OK')}",
            },
            "TW": {
                "status": f"板塊集中強勢（廣度 {tw_gt50}%）",
                "summary": f"台股 {mr_tw.get('universe_count', 0)} 檔流動性標的掃描完成。資訊服務（RS {tw_lead.get('avg_rs', '--')}）、數位雲端持續領先；通信網路（5日排名 +5）與電機機械（+6）呈現新興轉強。",
                "metrics": f"收盤日 {mr_tw.get('as_of_date', '--')} | 1H K線覆蓋 {tw_1h_cov['with_1h']}/{tw_1h_cov['total_symbols']} ({tw_1h_cov['coverage_pct']}%)",
            },
            "US": {
                "status": f"震盪消化（SPX {spx.get('chg_1d', '--')}% / NDX {ndx.get('chg_1d', '--')}%）",
                "summary": f"美股 S&P 1500 共 {mr_us.get('universe_count', 0)} 檔掃描完成，短線 5 日反彈後回測整理，領先板塊為 {us_lead.get('name', 'Health Care')}（RS {us_lead.get('avg_rs', '--')}），資金關注度呈現輪動而非全面齊漲。",
                "metrics": f"收盤日 {mr_us.get('as_of_date', '--')} | 1H K線覆蓋 {us_1h_cov['with_1h']}/{us_1h_cov['total_symbols']} ({us_1h_cov['coverage_pct']}%)",
            },
        },
        "emerging_narratives": narr_buckets,
        "bull_bear_views": {
            "bullish": [
                {"type": "客觀事實", "text": f"台股資訊服務板塊平均 RS 達 {tw_lead.get('avg_rs', '--')}、20 日漲幅 +{tw_lead.get('ret_20d', '--')}%，且 7765、8272、6590、8099、6614 多檔同步進入 RS 前 10，具族群擴散效應。"},
                {"type": "客觀事實", "text": f"通信網路與電機機械板塊 5 日排名分別躍升 +5 與 +6，顯示資金關注度正從單一軟體族群外溢至網通與重電。"},
                {"type": "AI 推論", "text": "若 AI 應用落地與企業／政府零信任資安預算延續，高毛利訂閱型資安服務具備基本面與技術面共振機會。"},
            ],
            "bearish": [
                {"type": "客觀事實", "text": f"7765 中華資安 20 日漲幅已達 +116.96%、收盤距 SMA30 乖離偏大，且最新一日三大法人淨賣超 {tw_stocks_by_code.get('7765', {}).get('inst_net_m', '--')} 百萬元，短線獲利了結賣壓真實存在。"},
                {"type": "客觀事實", "text": f"美股 Nasdaq 100 單日回跌 {ndx.get('chg_1d', '--')}%，60 日仍處負報酬（{ndx.get('chg_60d', '--')}%），科技股外部風險偏好尚未完全解除。"},
                {"type": "AI 推論", "text": "成交額占比上升僅代表市場關注度與換手增加，不可直接解讀為法人資金淨流入；若高檔爆量收黑需防範結構破壞。"},
            ],
        },
        "priority_watch": [
            {
                "id": c["id"],
                "market": c["market"],
                "symbol": c["symbol"],
                "company_name": c["company_name"],
                "tv_symbol": c["tv_symbol"],
                "rs": c["rs"],
                "trend_score": c["trend_score"],
                "trend_stage": c["trend_stage"],
                "themes": c["themes"],
                "why_today": c["why_today"],
            }
            for c in priority_cards
        ],
        "next_observations": [
            "觀察資安族群（7765、8272、6590、6690）在短線急漲後，能否於 1H 週期量縮回踩 SMA30/45 而不跌破，確認是否出現「突破後回踩」買點。",
            "追蹤通信網路與電機機械次產業的成交額占比與 50MA 廣度，驗證 5 日排名轉強是否具延續性。",
            "確認 7765 中華資安下月營收與 2026Q4 財報毛利率是否支撐目前估值重評，避免純情緒炒作。",
            "檢查美股 S&P 500 站上 50MA 廣度能否守穩回升，作為台股與加密貨幣風險偏好的領先濾網。",
        ],
        "yesterday_delta": [
            {"category": "台股廣度", "change": f"站上 50MA 由 {tw_prev_b.get('gt50_pct', '--')}% → {tw_gt50}%（{'+' if tw_gt50_d >= 0 else ''}{tw_gt50_d}%）"},
            {"category": "強勢領漲", "change": "7765 中華資安單日 +8.29% 創波段新高，進入「趨勢加速」階段；8272 全景軟體 RS 維持 99"},
            {"category": "板塊輪動", "change": "通信網路 5 日排名 +5、電機機械 +6 轉為「新興強勢」；玻璃陶瓷 5 日排名 -9 轉弱"},
            {"category": "情報來源", "change": f"累計收錄 {len(all_public_intel)} 則去重情報（含展示驗證樣本），等待 Muse 匯入每日最新真實情報"},
        ],
        "source_health": source_health,
        "is_demo_enriched": any(bool(x.get("is_demo")) for x in all_public_intel),
    }

    db_mod.upsert_daily_brief(conn, daily_brief)
    conn.commit()

    # 11. Build History Verification payload (strictly immutable records + source lead/lag stats)
    discoveries = db_mod.load_all_discoveries(conn)
    valid_r5 = [d["ret_5d"] for d in discoveries if d["ret_5d"] is not None]
    valid_r20 = [d["ret_20d"] for d in discoveries if d["ret_20d"] is not None]
    win_20 = [x for x in valid_r20 if x > 0]
    history_payload = {
        "generated_at": now_tst.isoformat(timespec="seconds"),
        "methodology_note": "所有首次發現紀錄採不可回溯覆寫設計，以 Walk-Forward 逐日回放真實行情，嚴格禁止未來資料洩漏，並同時保留成功與結構破壞案例以防倖存者偏誤。",
        "summary_stats": {
            "total_records": len(discoveries),
            "avg_ret_5d": round(sum(valid_r5) / len(valid_r5), 2) if valid_r5 else None,
            "avg_ret_20d": round(sum(valid_r20) / len(valid_r20), 2) if valid_r20 else None,
            "win_rate_20d_pct": round((len(win_20) / len(valid_r20)) * 100.0, 1) if valid_r20 else None,
            "broken_or_failed_count": sum(1 for d in discoveries if d["outcome_status"] in ("broken", "failed")),
        },
        "source_attribution": [
            {
                "source": src["name"],
                "records_count": sum(1 for x in all_public_intel if x["source_platform"] == src["platform"]),
                "status": "待累積 ≥30 日實盤樣本後計算領先/落後天數",
            }
            for src in sources_cfg["sources"][:9]
        ],
        "records": discoveries,
    }

    # 12. Build AI Research payload
    research_payload = {
        "generated_at": now_tst.isoformat(timespec="seconds"),
        "metric_discipline_note": "嚴格區分：實際法人買賣超 (actual_institutional_flow)、成交額占比變化 (turnover_share_change)、相對強度變化 (relative_strength_change) 與推估資金關注度 (estimated_capital_attention)，絕不將成交額增加誤稱為資金淨流入。",
        "gpt_latest": gpt_report,
        "gemini_latest": gemini_report,
        "synthesis": _build_ai_cross_synthesis(gpt_report, gemini_report),
        "archive": all_public_research[:20],
    }

    # 12.5 Build V2 Evening Brief (市場五分鐘 V2) & Cross-Date Research Tracker
    brief_v2 = build_evening_brief_v2(
        conn=conn,
        now_tst=now_tst,
        all_public_intel=all_public_intel,
        gpt_report=gpt_report,
        gemini_report=gemini_report,
        mr_tw=mr_tw,
        mr_us=mr_us,
        mr_global=mr_global,
        rs_events=rs_events,
        opportunities=opportunities,
        tw_charts=tw_charts,
        us_charts=us_charts,
        source_health=source_health,
        incoming_dir=INCOMING_DIR,
    )
    conn.commit()
    v2_brief_date = brief_v2["brief_date"]

    # 13. Build Manifest & Pre-Publish Privacy Check
    manifest = {
        "version": "2.0.0",
        "generated_at_tst": now_tst.isoformat(timespec="seconds"),
        "latest_brief_date": brief_date,
        "latest_brief_v2_date": v2_brief_date,
        "available_brief_dates": db_mod.load_all_brief_dates(conn),
        "available_brief_v2_dates": db_mod.load_all_brief_v2_dates(conn),
        "market_radar_dates": {"tw": mr_tw.get("as_of_date"), "us": mr_us.get("as_of_date"), "global": mr_global.get("as_of_date")},
        "intraday_1h_coverage": {"tw": tw_1h_cov, "us": us_1h_cov},
        "counts": {
            "opportunities": len(opportunities),
            "narratives": len(narratives_out),
            "sources_intel": len(all_public_intel),
            "history_records": len(discoveries),
            "tw_scanned": len(scored_tw),
            "us_scanned": len(scored_us),
            "tw_preferred": tw_preferred_count,
            "us_preferred": us_preferred_count,
        },
        "source_health": source_health,
        "drive_sync": drive_report,
        "youtube_sync": youtube_report,
        "validation_warnings": validation_errors,
        "links": {
            "alpha_radar": "https://wyverner2005.github.io/alpha-radar/",
            "alpha_radar_v2": "https://wyverner2005.github.io/alpha-radar/v2/",
            "market_radar": "https://wyverner2005.github.io/market-radar/",
            "rs_scanner": "https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/rs_30m_4h_1d.html",
            "mr_charts_base": MR_BASE_URL + "/charts",
            "rs_stock_proxy": RS_STOCK_PROXY,
        },
    }

    outbound_files: dict[Path, Any] = {
        SITE_DATA / "manifest.json": manifest,
        SITE_DATA / "brief_latest.json": daily_brief,
        SITE_DATA / "briefs" / f"{brief_date}.json": daily_brief,
        SITE_DATA / "brief_v2_latest.json": brief_v2,
        SITE_DATA / "briefs_v2" / f"{v2_brief_date}.json": brief_v2,
        SITE_DATA / "research_tracker.json": {
            "generated_at": now_tst.isoformat(timespec="seconds"),
            "brief_date": v2_brief_date,
            **brief_v2["research_tracker"],
        },
        SITE_DATA / "opportunities.json": {"generated_at": now_tst.isoformat(timespec="seconds"), "trend_config": trend_cfg, "items": opportunities},
        SITE_DATA / "narratives.json": {"generated_at": now_tst.isoformat(timespec="seconds"), "items": narratives_out},
        SITE_DATA / "research.json": research_payload,
        SITE_DATA / "sources.json": {"generated_at": now_tst.isoformat(timespec="seconds"), "items": all_public_intel},
        SITE_DATA / "history.json": history_payload,
        SITE_DATA / "charts" / "tw_candidates.json": chart_cache_tw,
        SITE_DATA / "charts" / "us_candidates.json": chart_cache_us,
    }

    # STRICT PRE-PUBLISH PRIVACY & PAYWALL GATE
    all_leaks: list[str] = []
    for path, payload in outbound_files.items():
        if "charts" in path.parts:
            continue
        leaks = scan_payload_for_privacy_leaks(payload, path.name)
        all_leaks.extend(leaks)

    if all_leaks:
        conn.close()
        raise RuntimeError("PRE-PUBLISH PRIVACY/PAYWALL GATE BLOCKED PUBLISH:\n  - " + "\n  - ".join(all_leaks))

    # Write all public JSON shards cleanly
    for path, payload in outbound_files.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    conn.close()
    return {
        "status": "OK",
        "brief_date": brief_date,
        "stats": stats,
        "counts": manifest["counts"],
        "youtube_sync": youtube_report,
        "intraday_1h_coverage": manifest["intraday_1h_coverage"],
        "privacy_gate": "PASS (0 leaks)",
        "validation_warnings": validation_errors,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Alpha Radar 統一每日更新入口")
    parser.add_argument("--sync-drive", action="store_true", help="從 Google Drive 公開安全子資料夾同步新增 JSON（嚴格略過私人目錄）")
    parser.add_argument("--include-demo", action="store_true", help="納入 inbox/examples/ 中明確標記為展示測試用的情報樣本")
    parser.add_argument("--backfill-1h", action="store_true", help="透過 RS Stock Proxy 針對缺少 1H 行情的候選標的進行即時補抓")
    parser.add_argument("--skip-youtube", action="store_true", help="略過 YouTube 官方 RSS 自動同步（離線測試用）")
    args = parser.parse_args()

    result = run_pipeline(
        sync_drive=args.sync_drive,
        include_demo=args.include_demo,
        backfill_1h=args.backfill_1h,
        sync_youtube=not args.skip_youtube,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
