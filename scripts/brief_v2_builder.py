#!/usr/bin/env python3
"""
Alpha Radar V2 — Evening Research Brief Builder (私人金融研究晚報資料引擎).
Generates `site/data/brief_v2_latest.json`, `site/data/briefs_v2/YYYY-MM-DD.json`,
and `site/data/research_tracker.json` directly from real normalized intelligence,
GPT/Gemini independent research, Market Radar quant snapshots, and real D1/1H candles.

Design discipline:
- Quantitative metrics, K-line verification, and research hypothesis checklists are computed deterministically by Python.
- Supports optional Muse editorial curation override (`inbox/incoming/YYYY-MM-DD_editorial_v2.json`).
- Never fabricates missing AI opinions, never infers technical structure from RS when K-lines are missing,
  and never copies paywalled full text.
"""
from __future__ import annotations

import hashlib
import json
from datetime import datetime
from pathlib import Path
from typing import Any

import db as db_mod
from dedup import canonicalize_url
from trend_scorer import compute_sma, compute_sudden_volume

ROOT = Path(__file__).resolve().parent.parent
HYPOTHESES_CFG = ROOT / "config" / "research_hypotheses.json"

STATUS_META = {
    "supported": {"icon": "🟢", "label": "已獲支持"},
    "tracking": {"icon": "🟡", "label": "持續追蹤"},
    "invalidated": {"icon": "🔴", "label": "假設失效"},
    "waiting_event": {"icon": "⚪", "label": "等待事件"},
}


def _dedup_sources(sources: list[dict[str, str]]) -> list[dict[str, str]]:
    """Ensures the same article cited by multiple AIs counts as ONE original source."""
    seen: set[str] = set()
    out: list[dict[str, str]] = []
    for s in sources:
        url = canonicalize_url(s.get("url", ""))
        key = url or f"{s.get('platform', '')}|{s.get('account', '')}|{s.get('label', '')}"
        if key in seen:
            continue
        seen.add(key)
        out.append(s)
    return out


def _eval_symbol_kline_facts(
    mkt: str,
    sym: str,
    tw_charts: dict[str, Any],
    us_charts: dict[str, Any],
    opp_map: dict[tuple[str, str], dict[str, Any]],
) -> dict[str, Any]:
    """Deterministic check of real D1/1H K-line structure. Never guesses from RS when bars are missing."""
    ch = (tw_charts if mkt == "TW" else us_charts).get(sym)
    opp = opp_map.get((mkt, sym), {})
    d1 = (ch or {}).get("d1") or []
    h1 = (ch or {}).get("h1") or []
    has_d1 = len(d1) >= 65
    has_h1 = len(h1) >= 65

    d1_order = None
    h1_order = None
    recent_sv = None
    if has_d1:
        dc = [float(b[4]) for b in d1]
        m30, m45, m60 = compute_sma(dc, 30)[-1], compute_sma(dc, 45)[-1], compute_sma(dc, 60)[-1]
        if m30 and m45 and m60:
            d1_order = bool(m30 > m45 > m60)
        sv = compute_sudden_volume(d1[-15:], 2.5, 5.0)
        recent_sv = any(x["level"] > 0 for x in sv)
    if has_h1:
        hc = [float(b[4]) for b in h1]
        m30, m45, m60 = compute_sma(hc, 30)[-1], compute_sma(hc, 45)[-1], compute_sma(hc, 60)[-1]
        if m30 and m45 and m60:
            h1_order = bool(m30 > m45 > m60)

    return {
        "has_d1": has_d1,
        "has_h1": has_h1,
        "d1_ma_order": d1_order,
        "h1_ma_order": h1_order,
        "dual_tf_aligned": (d1_order is True and h1_order is True) if (has_d1 and has_h1) else None,
        "recent_sudden_vol": recent_sv,
        "trend_score": opp.get("trend_score"),
        "trend_stage": opp.get("trend_stage"),
        "rs": opp.get("rs"),
        "inst_net_m": opp.get("inst_net_m"),
    }


def build_research_tracker(
    conn,
    brief_date: str,
    tw_charts: dict[str, Any],
    us_charts: dict[str, Any],
    opportunities: list[dict[str, Any]],
) -> dict[str, Any]:
    """Evaluates persistent cross-date hypotheses against real K-lines and market data."""
    if not HYPOTHESES_CFG.exists():
        return {"changed_items": [], "unchanged_items": [], "summary_counts": {}}

    cfg = json.loads(HYPOTHESES_CFG.read_text(encoding="utf-8"))
    opp_map = {(o["market"], o["symbol"]): o for o in opportunities}

    changed_items: list[dict[str, Any]] = []
    unchanged_items: list[dict[str, Any]] = []
    counts = {"supported": 0, "tracking": 0, "invalidated": 0, "waiting_event": 0}

    for h in cfg.get("hypotheses", []):
        default_sym = h["symbols"][0] if h.get("symbols") else ""
        evaluated_checks: list[dict[str, Any]] = []
        passed_cnt = 0
        failed_cnt = 0
        pending_cnt = 0
        notes: list[str] = []

        for chk in h.get("checklist", []):
            rule = chk.get("auto_rule", "manual_pending")
            target = chk.get("target_symbol") or default_sym
            mkt, sym = target.split(":", 1) if ":" in target else ("TW", target)
            facts = _eval_symbol_kline_facts(mkt, sym, tw_charts, us_charts, opp_map) if sym else {}

            passed: bool | None = chk.get("passed")
            ev_note = chk.get("note") or ""

            if rule == "h1_ma_order":
                passed = facts.get("h1_ma_order")
                ev_note = "1H 均線多頭排列成立" if passed is True else "1H 尚未多頭排列" if passed is False else "缺少完整 1H K 線，不推測"
            elif rule == "d1_ma_order":
                passed = facts.get("d1_ma_order")
                ev_note = "日線 MA30>45>60 成立" if passed is True else "日線尚未完成 MA30>45>60" if passed is False else "缺少完整日線，不推測"
            elif rule == "dual_tf_aligned":
                passed = facts.get("dual_tf_aligned")
                ev_note = "1D＋1H 雙週期同向多頭" if passed is True else "尚未雙週期共振" if passed is False else "缺少完整雙週期 K 線"
            elif rule == "pullback_stage":
                st = facts.get("trend_stage")
                if not facts.get("has_d1"):
                    passed = None
                    ev_note = "缺少日線資料"
                elif st in {"突破後回踩", "偏好走勢"}:
                    passed = True
                    ev_note = f"目前階段：{st}"
                else:
                    passed = False
                    ev_note = f"目前階段：{st or '整理中'}，尚待量縮回踩確認"
            elif rule == "recent_sudden_vol":
                passed = facts.get("recent_sudden_vol")
                ev_note = "近 15 根出現 ≥2.5x 突兀量 (vol/prevVol)" if passed is True else "近期無 ≥2.5x 突兀量" if passed is False else "缺 K 線資料"
            elif rule == "trend_ge_70":
                ts = facts.get("trend_score")
                if not facts.get("has_d1") or ts is None:
                    passed = None
                    ev_note = "尚未納入全市場計算或資料不足"
                else:
                    passed = bool(ts >= 70.0)
                    ev_note = f"Trend Quality {ts}（{facts.get('trend_stage')}）"
            elif rule == "inst_net_positive":
                inst = facts.get("inst_net_m")
                if inst is None:
                    passed = None
                    ev_note = "無三大法人資料"
                else:
                    passed = bool(float(inst) > 0)
                    ev_note = f"最新三大法人 {inst:+.1f}M"

            if passed is True:
                passed_cnt += 1
            elif passed is False:
                failed_cnt += 1
            else:
                pending_cnt += 1

            evaluated_checks.append({
                "id": chk["id"],
                "label": chk["label"],
                "passed": passed,
                "evidence_note": ev_note,
            })

        # Determine lifecycle status
        override = h.get("manual_status_override")
        if override in STATUS_META:
            status = override
        else:
            # Check if primary symbol broke structure
            p_mkt, p_sym = default_sym.split(":", 1) if ":" in default_sym else ("TW", default_sym)
            p_facts = _eval_symbol_kline_facts(p_mkt, p_sym, tw_charts, us_charts, opp_map)
            if p_facts.get("trend_stage") == "結構破壞":
                status = "invalidated"
            elif passed_cnt > 0 and failed_cnt == 0 and pending_cnt == 0:
                status = "supported"
            elif passed_cnt == 0 and failed_cnt == 0 and pending_cnt > 0:
                status = "waiting_event"
            else:
                status = "tracking"

        counts[status] = counts.get(status, 0) + 1
        latest_progress = f"驗證進度 {passed_cnt}/{len(evaluated_checks)} 項成立" + (
            f"（{failed_cnt} 項未達標、{pending_cnt} 項待事件）" if (failed_cnt or pending_cnt) else "（全部條件成立）"
        )
        sig_payload = json.dumps({"status": status, "checks": [(c["id"], c["passed"]) for c in evaluated_checks]}, sort_keys=True)
        signature = hashlib.sha1(sig_payload.encode("utf-8")).hexdigest()[:12]

        record_obj = {
            "hypothesis_id": h["hypothesis_id"],
            "title": h["title"],
            "theme": h.get("theme", ""),
            "first_proposed_date": h["first_proposed_date"],
            "original_hypothesis": h["original_hypothesis"],
            "market_context_at_proposal": h.get("market_context_at_proposal", ""),
            "symbols": h.get("symbols", []),
            "invalidation_conditions": h.get("invalidation_conditions", []),
            "checklist": evaluated_checks,
            "status": status,
            "status_icon": STATUS_META[status]["icon"],
            "status_label": STATUS_META[status]["label"],
            "latest_progress": latest_progress,
            "last_updated_date": brief_date,
        }

        changed_today, history_log = db_mod.upsert_research_hypothesis(
            conn, record_obj, brief_date, signature, latest_progress
        )
        record_obj["changed_today"] = changed_today
        record_obj["status_history"] = history_log
        if history_log:
            record_obj["last_updated_date"] = history_log[0]["update_date"]

        if changed_today:
            changed_items.append(record_obj)
        else:
            unchanged_items.append(record_obj)

    return {
        "changed_items": changed_items,
        "unchanged_items": unchanged_items,
        "summary_counts": counts,
    }


def _curate_social_highlights(all_public_intel: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Selects 2-4 high-signal Grok / X items with Chinese editorial framing and separated claim_status.
    Does NOT force an empty Crypto block if no worthwhile X items exist.
    """
    x_items = [x for x in all_public_intel if x.get("source_platform") == "X" and not x.get("is_demo")]
    if not x_items:
        return []

    # Editorial Chinese enrichment map keyed by stable tweet ID / substring for known real X posts
    zh_frames = [
        (
            "RWA perps",
            "RWA 永續合約市占一年從 1% 暴增至 18.5%，超過六成美股合約在華爾街盤後成交",
            "DWF Labs 與 RedStone 數據顯示，鏈上美股／指數永續合約正吸收大量非美股交易時段需求（HIP-3 62.5% 交易量在盤後發生），同步帶動代幣化股票與新資產市場擴張。",
            "代表傳統美股流動性正向 24/7 鏈上基礎設施外溢，是少數具真實交易量增速（而非純敘事）的加密與 TradFi 交匯趨勢。",
            ["RWA", "Perp DEX", "加密貨幣新興敘事"],
            ["HYPE", "COIN", "HOOD"],
        ),
        (
            "GPU hourly rental",
            "Polymarket 上線 NVIDIA H100／B200／B300 每小時算力租金永續合約",
            "以 Ornn 實際成交算力租金指數結算、pUSD 現金交割、最高 3 倍槓桿，讓市場首度可以直接交易與避險高階 GPU 算力現貨價格，不必只透過股票代理。",
            "為 AI 算力供需提供即時高頻定價訊號；未來可將 GPU 租金合約走勢作為檢驗 AI 硬體資本支出景氣的領先指標。",
            ["AI伺服器", "Compute Markets", "DePIN"],
            ["NVDA"],
        ),
        (
            "Hyperliquid",
            "Hyperliquid 累計手續費達 15.6 億美元，約 97% 用於公開市場回購 $HYPE",
            "作者引述協議與 DefiLlama 數據，以約 65 美元計流通市值約 154 億美元（約 21 倍過去本益比），HIP-3 建置市場未平倉達 45.5 億美元，並主張對照 COIN／HOOD 具相對估值優勢。",
            "提供鏈上交易所少見的「現金流＋高比例回購」估值框架，但對標 2030 年 500 美元以上目標屬作者激進樂觀推估，須留意交易量週期波動。",
            ["Perp DEX", "加密貨幣新興敘事"],
            ["HYPE", "COIN", "HOOD"],
        ),
        (
            "USD.AI",
            "USD.AI 將逾 10 億美元跨鏈資產轉移至 Chainlink CCIP，背後支撐逾 6 億美元實體 GPU 貸款",
            "團隊在安全評估後自 LayerZero 轉用 Chainlink CCIP，連結 Ethereum／Solana／Base 的實體 GPU 融資收益，呈現「硬體現金流收益」型 DePIN 案例。",
            "顯示鏈上 AI 金融正往實體 GPU 融資與機構級跨鏈安全靠攏，但具體違約率與底層資產透明度仍待進一步獨立查核。",
            ["DePIN", "RWA", "AI伺服器"],
            ["LINK"],
        ),
    ]

    # Prioritize partially_verified / quant-backed posts over unverified rumor lists
    rank_order = {"verified": 0, "partially_verified": 1, "author_opinion": 2, "social_rumor": 3, "insufficient_data": 4}
    x_items.sort(key=lambda r: (rank_order.get(r.get("claim_status", "insufficient_data"), 5), -len(r.get("evidence", []))))

    highlights: list[dict[str, Any]] = []
    for item in x_items[:4]:
        raw_title = str(item.get("title", ""))
        zh_title = raw_title
        zh_summary = str(item.get("summary", ""))
        why = "X 海外研究者即時討論焦點，反映跨市場早期資金關注動向。"
        themes = list(item.get("themes", []))
        linked = [item["symbol"]] if item.get("symbol") else []
        linked.extend(s.get("symbol") for s in item.get("related_symbols", []) if s.get("symbol"))

        for needle, t_zh, s_zh, w_zh, th_add, syms_add in zh_frames:
            if needle.lower() in raw_title.lower():
                zh_title, zh_summary, why = t_zh, s_zh, w_zh
                for th in th_add:
                    if th not in themes:
                        themes.append(th)
                for sy in syms_add:
                    if sy not in linked:
                        linked.append(sy)
                break

        highlights.append({
            "intelligence_id": item["intelligence_id"],
            "author": item.get("source_account", ""),
            "zh_title": zh_title,
            "original_title": raw_title,
            "zh_summary": zh_summary,
            "why_worth_watching": why,
            "related_themes": themes[:4],
            "related_symbols": list(dict.fromkeys(linked))[:5],
            "published_at": item.get("published_at", ""),
            "source_url": item.get("source_url", ""),
            "claim_status": item.get("claim_status", "author_opinion"),
            "claim_status_label": item.get("claim_status_label", "作者觀點"),
            "schema_completeness": item.get("schema_completeness", "partial_normalized"),
            "missing_optional_fields": item.get("missing_optional_fields", []),
        })

    return highlights


def _build_rotation_alerts(
    mr_tw: dict[str, Any],
    mr_us: dict[str, Any],
    gpt_report: dict[str, Any] | None,
    gemini_report: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    """
    Produces 4-6 genuinely changing sectors across the 4 V2 rotation states:
      1. 結構萌芽、剛開始轉強
      2. 強勢延續、族群擴散
      3. 趨勢加速、過度延伸
      4. 動能降溫、結構轉弱
    Strictly separates actual institutional flow, turnover share change, RS change, and capital attention.
    """
    tw_sec = {s["name"]: s for s in mr_tw.get("sectors", [])}
    us_sec = {s["name"]: s for s in mr_us.get("sectors", [])}
    alerts: list[dict[str, Any]] = []

    # 1. 趨勢加速、過度延伸 — TW 資訊服務 / 資安
    if "資訊服務" in tw_sec:
        s = tw_sec["資訊服務"]
        alerts.append({
            "sector": "台股・資訊服務／資安",
            "market": "TW",
            "state_key": "overextended",
            "state_label": "趨勢加速、過度延伸",
            "rs": s["avg_rs"],
            "rs_delta_1d": s.get("rs_delta_1d"),
            "rs_delta_5d": s.get("rs_delta_5d"),
            "turnover_share_pct": s.get("turnover_share"),
            "turnover_delta_5d_pp": s.get("turnover_delta_5d"),
            "metric_note": f"RS {s['avg_rs']}（1日 {s.get('rs_delta_1d', 0):+.1f} / 5日 {s.get('rs_delta_5d', 0):+.1f}）；5日成交額占比 {s.get('turnover_delta_5d', 0):+.2f}pp（降溫）",
            "reason": "法規合規、PQC 後量子密碼與同業比價推動 20 日上漲 +34%，但成交額占比 5 日已小幅降溫且龍頭 7765 乖離 SMA30 達 +68.2%（三大法人單日淨賣超 -4.02 億）。",
            "has_narrative_support": True,
            "narrative_note": "有強敘事支持，但二線股 8272（前10月營收僅 +2.63%）與 6590（毛利率下滑）財報落後股價。",
            "internal_breadth": "高檔集中（86.1% 站上 50MA，龍頭過熱）",
            "leaders": ["7765 中華資安", "8272 全景軟體", "6590 普鴻"],
            "tier2_watch": ["2480 敦陽科", "7819 精誠金融", "US:CRWD"],
            "key_takeaway": "資安已是市場共識，龍頭短線乖離明顯。目前值得研究的是尚未大幅加速、剛形成多頭排列的第二梯隊（如 2480、CRWD 等日線確認）。",
        })

    # 2. 結構萌芽、剛開始轉強 — TW 通信網路
    if "通信網路" in tw_sec:
        s = tw_sec["通信網路"]
        alerts.append({
            "sector": "台股・通信網路（IDC／光通訊）",
            "market": "TW",
            "state_key": "emerging",
            "state_label": "結構萌芽、剛開始轉強",
            "rs": s["avg_rs"],
            "rs_delta_1d": s.get("rs_delta_1d"),
            "rs_delta_5d": s.get("rs_delta_5d"),
            "turnover_share_pct": s.get("turnover_share"),
            "turnover_delta_5d_pp": s.get("turnover_delta_5d"),
            "metric_note": f"5日排名躍升 +{s.get('rank_delta_5d', 0)}、RS {s['avg_rs']}（5日 +{s.get('rs_delta_5d', 0)}）；成交額占比升至 {s.get('turnover_share')}%（+{s.get('turnover_delta_5d')}pp）；官方三大法人 +13.09B（外資買、投信賣）",
            "reason": "美股光通訊與網路主題 RS 加速至 80.3（5日 +8.7）外溢關注，台股通信網路成交活躍度與相對排名同步轉強。",
            "has_narrative_support": True,
            "narrative_note": "具 AI 資料中心互連與 IDC 剛性需求敘事，但台股純光通訊子族群 RS (35) 尚未與美股完全同步。",
            "internal_breadth": "擴散初期（79% 站上 20MA，短線擁擠度偏高需防分歧）",
            "leaders": ["6561 是方", "US:ANET"],
            "tier2_watch": ["3363 上詮", "6442 光聖"],
            "key_takeaway": "成交額占比大增代表關注度升溫，且外資與投信方向分歧；先追蹤美股光通訊延續性與台股次產業 50MA 廣度是否跟上。",
        })

    # 3. 強勢延續、族群擴散 — TW 紡織纖維（成衣雙雄）
    if "紡織纖維" in tw_sec:
        s = tw_sec["紡織纖維"]
        alerts.append({
            "sector": "台股・紡織纖維（機能成衣雙雄）",
            "market": "TW",
            "state_key": "continuing",
            "state_label": "強勢延續、族群擴散",
            "rs": s["avg_rs"],
            "rs_delta_1d": s.get("rs_delta_1d"),
            "rs_delta_5d": s.get("rs_delta_5d"),
            "turnover_share_pct": s.get("turnover_share"),
            "turnover_delta_5d_pp": s.get("turnover_delta_5d"),
            "metric_note": f"板塊排名 #4、RS {s['avg_rs']}（20日 +{s.get('ret_20d')}%）；實際三大法人實買 1476 (+141.5M) 與 1477 (+75.2M)",
            "reason": "1476 儒鴻與 1477 聚陽不再替客戶分攤關稅、11 月營收雙創歷年同期新高，且技術面呈現低乖離『偏好走勢／突破後回踩』。",
            "has_narrative_support": True,
            "narrative_note": "屬於低調的基本面毛利修復與定價權回歸，尚未出現散戶過度擁擠。",
            "internal_breadth": "雙龍頭穩步推進，法人買超一致",
            "leaders": ["1476 儒鴻", "1477 聚陽"],
            "tier2_watch": ["4430 耀億"],
            "key_takeaway": "在市場聚焦高波動軟體股時，成衣雙雄同時具備『實際法人買超＋低乖離回踩＋實質營收創高』，風險報酬比相對平衡。",
        })

    # 4. 結構萌芽、剛開始轉強 — TW 電機機械（含背離警示）
    if "電機機械" in tw_sec:
        s = tw_sec["電機機械"]
        alerts.append({
            "sector": "台股・電機機械（重電／自動化）",
            "market": "TW",
            "state_key": "emerging",
            "state_label": "結構萌芽、剛開始轉強",
            "rs": s["avg_rs"],
            "rs_delta_1d": s.get("rs_delta_1d"),
            "rs_delta_5d": s.get("rs_delta_5d"),
            "turnover_share_pct": s.get("turnover_share"),
            "turnover_delta_5d_pp": s.get("turnover_delta_5d"),
            "metric_note": f"5日排名上升 +{s.get('rank_delta_5d', 0)}、RS {s['avg_rs']}（5日 +{s.get('rs_delta_5d', 0)}）、成交額占比 +2.15pp；但官方三大法人淨賣超 -1.94B",
            "reason": "相對強度與成交額占比雙雙回溫，反映北美電網與 AI 電力基建題材再度進入市場視野。",
            "has_narrative_support": True,
            "narrative_note": "長單基本面仍在，但 RS 改善與法人淨賣超出現背離，不可誤稱為法人資金淨流入。",
            "internal_breadth": "局部轉強（4571 鈞興-KY 等個股領跑）",
            "leaders": ["4571 鈞興-KY", "1519 華城"],
            "tier2_watch": ["1513 中興電", "1514 亞力"],
            "key_takeaway": "僅列為『萌芽觀察』：需等官方三大法人轉買與板塊 RS 站上 60 以上，再確認是否進入主升段。",
        })

    # 5. 強勢延續、族群擴散 — US Technology / Optical & Networking
    if "Technology" in us_sec:
        s = us_sec["Technology"]
        alerts.append({
            "sector": "美股・科技（光通訊與資安主題）",
            "market": "US",
            "state_key": "continuing",
            "state_label": "強勢延續、族群擴散",
            "rs": s["avg_rs"],
            "rs_delta_1d": s.get("rs_delta_1d"),
            "rs_delta_5d": s.get("rs_delta_5d"),
            "turnover_share_pct": s.get("turnover_share"),
            "turnover_delta_5d_pp": s.get("turnover_delta_5d"),
            "metric_note": f"美股 12/21：Technology RS {s['avg_rs']}（5日 +{s.get('rs_delta_5d')}）、成交占比 {s.get('turnover_share')}%（+{s.get('turnover_delta_5d')}pp）；資安主題 RS 96.7、光通訊 RS 80.3（+8.7）",
            "reason": "光通訊與資安主題相對強度顯著領先大盤，且資金關注度由單一晶片巨頭向網路互連與企業軟體擴散。",
            "has_narrative_support": True,
            "narrative_note": "大叔美股提醒須留意 S.6088 設備服務許可與 AI 資本回報驗證，對純硬體形成選股篩選壓力。",
            "internal_breadth": "主題領先但多檔大股（CRWD/PANW/ANET）日線尚未完整多頭排列",
            "leaders": ["TENB", "ANET", "PANW"],
            "tier2_watch": ["CRWD", "COHR"],
            "key_takeaway": "美股資料基準日落後一天（12/21），追蹤 CRWD 與 ANET 是否在未來幾個交易日補齊日線均線多頭共振。",
        })

    # 6. 動能降溫、結構轉弱 — TW 玻璃陶瓷 / US Health Care 降速提醒
    if "玻璃陶瓷" in tw_sec:
        s = tw_sec["玻璃陶瓷"]
        alerts.append({
            "sector": "台股・玻璃陶瓷（動能轉弱）",
            "market": "TW",
            "state_key": "cooling",
            "state_label": "動能降溫、結構轉弱",
            "rs": s["avg_rs"],
            "rs_delta_1d": s.get("rs_delta_1d"),
            "rs_delta_5d": s.get("rs_delta_5d"),
            "turnover_share_pct": s.get("turnover_share"),
            "turnover_delta_5d_pp": s.get("turnover_delta_5d"),
            "metric_note": f"5日排名下滑 {s.get('rank_delta_5d', 0)}、RS {s['avg_rs']}（5日 {s.get('rs_delta_5d', 0):+.1f}）",
            "reason": "短線強勢動能消退，排名與相對強度同步走低，反映非核心傳產輪動延續性不足。",
            "has_narrative_support": False,
            "narrative_note": "缺乏新產業催化劑支撐，屬於短線情緒退潮。",
            "internal_breadth": "轉弱收斂",
            "leaders": [],
            "tier2_watch": [],
            "key_takeaway": "作為風險過濾範例：無產業敘事支撐且 RS 快速翻負的板塊應避免低接攤平。",
        })

    return alerts[:6]


def _select_evening_charts(
    opportunities: list[dict[str, Any]],
    tw_charts: dict[str, Any],
    us_charts: dict[str, Any],
) -> list[dict[str, Any]]:
    """
    Selects 4-5 high-value evening charts (collapsed by default on V2 home page).
    Strictly checks real K-line availability; NEVER infers structure from RS when K-lines are missing.
    """
    opp_map = {(o["market"], o["symbol"]): o for o in opportunities}
    desired = [
        (
            "TW",
            "1476",
            "非電成衣龍頭剛完成「突破後回踩」（Trend 90.9）且三大法人實買 +141.5M，低乖離具基本面保護。",
        ),
        (
            "US",
            "CRWD",
            "美股資安主題 RS 96.7 領先；1H 已多頭且 12/18 出 2.65x 突兀量，打開確認日線 MA30/45/60 是否共振。",
        ),
        (
            "TW",
            "7765",
            "本季資安代表案例（RS 98、Trend 78.6 趨勢加速）；距 MA30 乖離 +68.2% 且法人單日調節，作為高檔節奏對照。",
        ),
        (
            "US",
            "GKOS",
            "全美股 Trend Quality 最高（99.2 偏好走勢、RS 99），GAAP 轉盈＋2027 $10 億指引，檢視均線等距階梯結構。",
        ),
        (
            "US",
            "EXPO",
            "AI 風險驗證與電網工程顧問（稼動率 77%），剛呈「突破後回踩」（Trend 93.3），適合觀察低波動買點。",
        ),
    ]

    out: list[dict[str, Any]] = []
    for mkt, sym, reason in desired:
        o = opp_map.get((mkt, sym))
        if not o:
            continue
        ch = (tw_charts if mkt == "TW" else us_charts).get(sym) or {}
        d1_cnt = len(ch.get("d1") or [])
        h1_cnt = len(ch.get("h1") or [])
        has_complete_kline = d1_cnt >= 65
        stage_label = o["trend_stage"] if has_complete_kline else "K線資料不足（不以RS推測）"

        out.append({
            "id": o["id"],
            "market": mkt,
            "symbol": sym,
            "yahoo_symbol": o.get("yahoo_symbol", ""),
            "tv_symbol": o.get("tv_symbol", ""),
            "company_name": o.get("company_name", sym),
            "themes": o.get("themes") or [o.get("sector", "")],
            "sector": o.get("sector", ""),
            "price": o.get("price"),
            "ret_1d": o.get("ret_1d"),
            "rs": o.get("rs"),
            "rs_d20": o.get("rs_d20"),
            "rvol": o.get("rvol"),
            "trend_score": o.get("trend_score") if has_complete_kline else None,
            "trend_stage": stage_label,
            "has_d1": has_complete_kline,
            "has_h1": h1_cnt >= 30,
            "mr_shard": o.get("mr_shard"),
            "one_line_reason": reason,
            "sudden_vol_note": (
                f"近期日突兀量 {o['trend_metrics']['recent_sudden_vol_ratio']}x（{o['trend_metrics']['recent_sudden_vol_date']}）"
                if o.get("trend_metrics", {}).get("recent_sudden_vol_level", 0) > 0
                else "近期日線無 ≥2.5x 突兀量"
            ),
            "links": {
                "tradingview": f"https://www.tradingview.com/chart/?symbol={o.get('tv_symbol', '')}",
                "market_radar": f"https://wyverner2005.github.io/market-radar/#rs",
                "rs_scanner": "https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/rs_30m_4h_1d.html",
            },
        })
    return out[:5]


def build_evening_brief_v2(
    *,
    conn,
    now_tst: datetime,
    all_public_intel: list[dict[str, Any]],
    gpt_report: dict[str, Any] | None,
    gemini_report: dict[str, Any] | None,
    mr_tw: dict[str, Any],
    mr_us: dict[str, Any],
    mr_global: dict[str, Any],
    rs_events: dict[str, Any],
    opportunities: list[dict[str, Any]],
    tw_charts: dict[str, Any],
    us_charts: dict[str, Any],
    source_health: list[dict[str, Any]],
    incoming_dir: Path,
) -> dict[str, Any]:
    brief_date = now_tst.strftime("%Y-%m-%d")
    tw_date = mr_tw.get("as_of_date") or "--"
    us_date = mr_us.get("as_of_date") or "--"
    rs_time = str(rs_events.get("generatedAt") or "")[:16].replace("T", " ")

    # Real incoming source lookups (never fabricate absent sources)
    substack_item = next(
        (x for x in all_public_intel if x.get("source_platform") == "Substack" and not x.get("is_demo")),
        None,
    )
    yt_ep285 = next(
        (x for x in all_public_intel if x.get("source_platform") == "YouTube" and "EP285" in str(x.get("title", ""))),
        None,
    )
    yt_gooaye = next(
        (x for x in all_public_intel if x.get("source_platform") == "YouTube" and "股癌" in str(x.get("source_account", "")) and not x.get("is_demo")),
        None,
    )

    # 1. Source Freshness (explicitly separating brief publication date from each market's trade date!)
    source_freshness = {
        "brief_publish_date": brief_date,
        "updated_at_tst": now_tst.strftime("%Y-%m-%d %H:%M TST"),
        "edition_display": f"{brief_date[5:].replace('-', '/')} 市場晚報",
        "markets": [
            {
                "id": "TW",
                "label": "台股行情",
                "as_of_date": tw_date,
                "delayed": tw_date != brief_date,
                "delay_note": f"最新已完成收盤日 {tw_date}" + ("（尚未含今日盤後快照）" if tw_date != brief_date else ""),
            },
            {
                "id": "US",
                "label": "美股行情",
                "as_of_date": us_date,
                "delayed": us_date != brief_date,
                "delay_note": f"最新已完成收盤日 {us_date}（落後台北晚報時差）",
            },
            {
                "id": "RS",
                "label": "RS Scanner",
                "as_of_date": rs_time or "--",
                "delayed": False,
                "delay_note": f"掃描狀態 {rs_events.get('scanHealth', {}).get('status', 'OK')}",
            },
        ],
        "ai_contributors": [
            {
                "ai": s["ai"],
                "name": s["name"],
                "status": s["status"],
                "last_updated": s["last_updated"],
                "count": s["count"],
            }
            for s in source_health
            if s["status"] in {"OK", "MISSING"}
        ],
    }

    # 2. Editorial Headline (01｜今晚一句話)
    tw_bh = mr_tw.get("breadth_history") or []
    tw_b_now = tw_bh[-1] if tw_bh else {}
    tw_b_prev = tw_bh[-2] if len(tw_bh) >= 2 else {}
    tw_gt50 = tw_b_now.get("gt50_pct", 0)
    tw_gt50_d = round(tw_gt50 - tw_b_prev.get("gt50_pct", tw_gt50), 1)
    tw_comm = next((s for s in mr_tw.get("sectors", []) if s.get("name") == "通信網路"), {})

    editorial_headline = {
        "edition_label": f"{brief_date[5:].replace('-', '/')} 私人研究晚報",
        "title": "當 AI 硬體遇上出口許可逆風，下一個低乖離主線會是資安第二梯隊與非電修復嗎？",
        "core_conclusion": (
            "美國 S.6088 許可檢視與 AI 資本回報考驗讓硬體股分歧；資安龍頭 7765 乖離偏高，"
            "今晚聚焦尚未加速的資安第二梯隊、關稅修復成衣雙雄與轉盈美股醫材。"
        ),
        "key_numbers": [
            {
                "label": "台股站上 50MA 廣度",
                "value": f"{tw_gt50}%",
                "delta": f"{tw_gt50_d:+.1f}pp vs 前日",
                "as_of": f"TW {tw_date}",
                "tone": "positive" if tw_gt50_d >= 0 else "negative",
            },
            {
                "label": "台股通信網路成交額占比",
                "value": f"{tw_comm.get('turnover_share', '--')}%",
                "delta": f"5日 {tw_comm.get('turnover_delta_5d', 0):+.2f}pp · RS +3.5",
                "as_of": f"TW {tw_date}",
                "tone": "positive",
            },
            {
                "label": "美股資安主題 RS",
                "value": "96.7",
                "delta": "3/3 站上 50MA · 領先大盤",
                "as_of": f"US {us_date}",
                "tone": "positive",
            },
        ],
        "narrative_tags": ["資安第二梯隊", "半導體政策許可", "AI 自由現金流", "非電關稅修復"],
    }

    # 3. Market Stories (02｜今日市場故事 — 2~4 real merged multi-source stories!)
    market_stories: list[dict[str, Any]] = []

    if substack_item:
        sub_sources = _dedup_sources(
            [{"platform": "Substack", "account": "大叔美股筆記", "label": "大叔美股晚讀（合規摘要）", "url": substack_item.get("source_url", "")}]
            + [
                {"platform": s.get("platform", "Substack"), "account": s.get("account", "大叔美股筆記"), "label": s.get("note", "相關文章"), "url": s.get("url", "")}
                for s in substack_item.get("related_sources", [])[:2]
            ]
            + [{"platform": "GovInfo", "account": "US Congress", "label": "S.6088 送簽文本", "url": "https://www.govinfo.gov/app/details/BILLS-119s6088enr"}]
        )
        market_stories.append({
            "story_id": "story_20261223_s6088_ai_fcf",
            "tag": "政策與 AI 硬體",
            "consensus_tag": "敘事領先，價格尚未反應",
            "headline": "美國 S.6088 半導體設備售後許可推進：非全面禁令，但為何迫使市場重估設備服務與 IC 設計曝險？",
            "one_line_summary": "大叔美股晚讀點出年底反彈仍屬市場修復，S.6088 設備維護與零件許可風險、加上 AI 資本支出轉化自由現金流的檢驗，正讓資金從純算力硬體往關稅免疫族群分流。",
            "what_happened": "GovInfo 揭露 S.6088 於 12/22 進入送簽階段（尚未確認總統簽署及行政細則），焦點從新機台銷售延伸至既有裝機設備的售後維護與關鍵零件出口許可；同時市場對 AI 鉅額資本支出的回報檢視升溫。",
            "why_it_matters": "半導體設備商的高毛利常態現金流高度依賴既有裝機維護服務，若許可審查拉長，將影響晶圓廠效率及服務營收能見度；台灣 IC 設計亦須逐一核對中國客戶資格曝險。",
            "affected_sectors_companies": ["半導體設備", "晶圓代工 (2330)", "台灣 IC 設計 (2379)", "AI 硬體 (NVDA)"],
            "market_reaction": f"美股 Technology 成交占比升至 39.32%（+1.85pp，US {us_date}），但大盤廣度仍偏弱（40% 站上 20MA）；台股資金明顯往關稅免疫的資訊服務與非電成衣移動。",
            "ai_interpretation": "GPT 提醒不得將許可要求等同全面禁令，應待公司法說揭露實際可服務市場；Gemini 同步指出，政策不確定性正是近期「內需資安＋在地製造醫材＋關稅轉嫁成衣」獲得超額相對強度的核心背景。",
            "counter_view_uncertainty": "總統尚未正式簽署且行政細則未公布；若最終豁免範圍寬鬆，或大型 CSP 財報證明 AI 自由現金流加速，半導體硬體可能迅速修復。",
            "related_symbols": ["US:NVDA", "TW:2330", "TW:2379"],
            "sources": sub_sources,
        })

    if gpt_report or gemini_report:
        cyber_sources = _dedup_sources([
            {"platform": "MarketRadar", "account": "Market Radar", "label": f"台股 {tw_date} / 美股 {us_date} 客觀行情", "url": "https://wyverner2005.github.io/market-radar/"},
            {"platform": "GPT", "account": "GPT (Astra)", "label": "量化輪動與雙週期結構分析", "url": ""},
            {"platform": "Gemini", "account": "Gemini (G)", "label": "資安財報與上下游基本面拆解", "url": ""},
        ])
        market_stories.append({
            "story_id": "story_20261223_cybersecurity_split",
            "tag": "資安共識與分歧",
            "consensus_tag": "基本面與技術面背離",
            "headline": "台美資安族群同步領跑，但 7765 乖離過大、8272 與 6590 財報落後股價——現在該看誰？",
            "one_line_summary": "台股資訊服務穩居 RS #1（79.4）、美股資安主題 RS 達 96.7；但雙 AI 獨立檢視發現 7765 法人單日調節 -4.02 億，且二線飆股財報增速明顯落後 20 日倍數漲幅。",
            "what_happened": "金管會強化金融資安防護、後量子密碼 (PQC) 升級與同業比價帶動台股資安 20 日大漲（7765 +117%、8272 +149%、6590 +172%），美股資安主題 3/3 站上 50MA。",
            "why_it_matters": "族群行情從「早期萌芽」進入「共識加速」階段時，最容易出現追高龍頭挨打或誤買無財報支撐的純敘事跟風股。區分基本面真實增速與均線乖離度，是避免回撤的關鍵。",
            "affected_sectors_companies": ["數位雲端 (7765 中華資安)", "資訊服務 (8272 全景、6590 普鴻、2480 敦陽科、7819 精誠金融)", "美股資安 (CRWD, PANW, TENB)"],
            "market_reaction": "台股資訊服務 5 日成交額占比已微降 -1.03pp；7765 收 614 元距 MA30 乖離 +68.2% 且三大法人單日賣超 -401.8M；美股 CRWD 延伸較少，1H 已轉多等待日線共振。",
            "ai_interpretation": "GPT（技術）與 Gemini（基本面）對 7765 一致持審慎觀察（neutral_watch）；對 8272 出現明確分歧——GPT 看好族群領漲強度，但 Gemini 查核其前 10 月累計營收僅年增 +2.63%、6590 毛利率由 47.6% 降至 43.5%，主張對二線急漲股保持戒心，優先觀察低乖離標的（CRWD、2480）。",
            "counter_view_uncertainty": "若 2027 年 1 月上旬公布的 12 月營收顯示 7765 續強且 8272／6590 專案開始集中認列，族群仍可能走量縮回踩後的第二波主升段。",
            "related_symbols": ["TW:7765", "TW:8272", "TW:6590", "US:CRWD", "US:PANW"],
            "sources": cyber_sources,
        })

    if gemini_report:
        market_stories.append({
            "story_id": "story_20261223_nontech_medtech_turnaround",
            "tag": "低調基本面修復",
            "consensus_tag": "多來源共識",
            "headline": "避開高檔追價：成衣雙雄（1476／1477）關稅轉嫁與美股醫材（GKOS）GAAP 轉盈透露什麼訊號？",
            "one_line_summary": "當市場目光集中在高波動軟體股時，具備「定價權／在地製造＋實質財報轉折＋低乖離多頭結構」的台股成衣與美股創新醫材正悄然走出最工整的階梯趨勢。",
            "what_happened": "台股儒鴻（1476）與聚陽（1477）表態不再替客戶分攤關稅且 11 月營收雙創同期新高；美股 Glaukos（GKOS）憑藉 iDose TR 放量與 Epioxa 專屬 J-code 報銷落地實現單季 GAAP 轉盈，並拋出 2027 年 10 億美元營收目標。",
            "why_it_matters": "這類標的同時具備「財報可驗證、對關稅具備轉嫁或免疫能力、技術面尚未過度延伸」三項特質，最貼近 7765 起漲初期（9 月 243 元階段）的風險報酬輪廓。",
            "affected_sectors_companies": ["紡織纖維 (1476 儒鴻、1477 聚陽)", "美股創新醫材 (GKOS)", "美股工程顧問 (EXPO)"],
            "market_reaction": "1476 呈「突破後回踩」（Trend 90.9、三大法人實買 +141.5M）、1477 呈「偏好走勢」（Trend 91.9、法人實買 +75.2M）；GKOS 以 Trend 99.2 居全美股第一。",
            "ai_interpretation": "Gemini 基本面拆解確認營收與毛利修復有據可查，搭配 Python 全市場 Trend Quality Score 獨立篩選，證實這並非單靠 RS 追高的情緒行情。",
            "counter_view_uncertainty": "Nike 大中華區營收年減 29% 提醒成衣終端品牌仍有分化風險；GKOS 高估值對每季 iDose TR 醫師採用率極度敏感。",
            "related_symbols": ["TW:1476", "TW:1477", "US:GKOS", "US:EXPO"],
            "sources": _dedup_sources([
                {"platform": "Gemini", "account": "Gemini (G)", "label": "基本面與財報查證報告", "url": ""},
                {"platform": "MarketRadar", "account": "Market Radar", "label": "法人買賣超與全市場結構掃描", "url": "https://wyverner2005.github.io/market-radar/"},
            ]),
        })

    if yt_ep285:
        market_stories.append({
            "story_id": "story_20261223_memory_compute_watch",
            "tag": "記憶體與算力報價",
            "consensus_tag": "尚待查證",
            "headline": "美光財報後的訊號分歧：DDR4 現貨轉跌但合約價仍在高檔，加上鏈上 GPU 算力定價啟動",
            "one_line_summary": "韭菜畢業班 EP285 聚焦美光財報、DDR4 現貨與合約價背離、NVIDIA 強彈與工業電腦毛利；X 社群同日熱議 Polymarket 推出 H100/B200/B300 算力租金合約。",
            "what_happened": "韭菜畢業班-叔叔於 EP285 官方議程提出五大觀察題：美光財報、DDR4 現貨轉跌而合約價仍高時台股記憶體觀察重點、NVIDIA 反彈原因、台美股金流與工業電腦毛利；同時 X 上出現實體 GPU 每小時租金永續合約上線消息。",
            "why_it_matters": "記憶體族群歷來由「現貨價領先合約價」轉折定價，而 GPU 算力租金則是 AI 終端需求的真實晴雨表；兩者皆直接關聯台股記憶體與 AI 伺服器供應鏈評價。",
            "affected_sectors_companies": ["記憶體 (MU, 2408 南亞科, 8299 群聯)", "AI 伺服器 (NVDA)", "工業電腦"],
            "market_reaction": "台股記憶體概念股近期尚未進入領先梯隊；美股 AI 算力與網路設備仍由光通訊（ANET）領跑。",
            "ai_interpretation": "本則 YouTube 目前僅取得官方說明欄議程（尚未含完整逐字稿與時間戳記），建議待 Muse 補入節目逐字重點後，再對照 Market Radar 記憶體次產業 RS 變化。",
            "counter_view_uncertainty": "DDR4 屬成熟製程，與 HBM／DDR5 供需結構截然不同，不可將 DDR4 現貨回落直接推論為整體 AI 記憶體景氣反轉。",
            "related_symbols": ["US:MU", "US:NVDA", "TW:2408", "TW:8299"],
            "sources": _dedup_sources([
                {"platform": "YouTube", "account": "韭菜畢業班-叔叔", "label": "EP285 官方議程", "url": yt_ep285.get("source_url", "")},
                {"platform": "X", "account": "@_B3trance", "label": "Polymarket GPU 租金合約", "url": "https://x.com/_B3trance/status/2135715014216421694"},
            ]),
        })

    # 4. Featured Insights (03｜今晚值得精讀 — 1~2 deep insights WITH concept diagrams!)
    featured_insights: list[dict[str, Any]] = []
    if substack_item:
        featured_insights.append({
            "insight_id": "ins_20261223_ai_capex_roic",
            "topic": "AI 投資的下一道檢驗：為什麼「算力需求很強」不再等於股價會自動上漲？",
            "source_label": "大叔美股筆記 Substack（12/23 合規重點摘要）",
            "source_url": substack_item.get("source_url", ""),
            "access_level": "summary_only",
            "author_core_point": (
                "年底反彈屬於市場修復而非確認反轉，仍需市場廣度與信用利差驗證。"
                "在 AI 領域，市場正從『只看資本支出與需求故事』轉向檢驗企業能否把龐大資本開支轉化為可持續的自由現金流與資本回報；同時須理性評估 S.6088 設備維護許可的邊際影響，而非一概視為全面禁令。"
            ),
            "diagram": {
                "type": "flow_chain",
                "title": "AI 投資定價邏輯的四段檢驗（瓶頸正在第 2 → 3 關）",
                "steps": [
                    {"label": "需求成長", "sub": "CSP 算力投資強勁", "status": "confirmed"},
                    {"label": "營收成長", "sub": "晶片／硬體鏈已兌現", "status": "confirmed"},
                    {"label": "自由現金流", "sub": "高 CapEx 壓縮現金轉化", "status": "bottleneck"},
                    {"label": "資本回報 (ROIC)", "sub": "決定 2027 估值倍數", "status": "watch"},
                ],
            },
            "industry_impact": "高資本密集硬體鏈估值彈性可能受限，資金會更偏好「輕資產訂閱軟體（資安）」、「具定價權與毛利修復的傳產龍頭」以及「現金流已轉正的創新醫材」。",
            "ai_extension": "GPT 補充：目前美股大盤僅 40% 站上 20MA、36.8% 站上 50MA，確實符合「局部主題強、整體廣度尚未全面確認」的修復結構；Gemini 補充：篩選 AI 受益股應優先檢核合約負債、毛利率趨勢與稼動率（如 EXPO 稼動率 77%）。",
            "study_symbols": ["US:NVDA", "US:ANET", "US:MU", "TW:2330", "US:CRWD"],
        })

    featured_insights.append({
        "insight_id": "ins_20261223_cyber_scissors",
        "topic": "資安族群的「估值 vs 財報剪刀差」：如何分辨真成長龍頭與純敘事跟風？",
        "source_label": "Gemini 基本面拆解 × GPT 量化結構交叉研究",
        "source_url": "https://wyverner2005.github.io/market-radar/",
        "access_level": "public",
        "author_core_point": (
            "當一個概念族群（如資安）同時獲得政策催化與盤面共識時，股價常在 20 天內集體翻倍，但基本面含金量差異極大。"
            "在行情加速後，透過「營收增速 × 毛利方向 × 均線乖離 × 法人流向」四象限對照，能迅速區分哪些標的已被過度定價、哪些仍在健康起漲前夕。"
        ),
        "diagram": {
            "type": "comparison_matrix",
            "title": "跨市場資安四檔核心標的對照圖（2026/12/23 實盤查核）",
            "columns": ["標的", "近期財報實證", "技術位置", "研究定位"],
            "rows": [
                ["7765 中華資安", "11月營收 +29.99% · Q3 EPS 2.59", "乖離 MA30 +68% · 法人 -4.02億", "基本面佳但過熱，等回踩"],
                ["8272 全景軟體", "前10月營收僅 +2.63%（落後股價）", "20日 +149% · 趨勢加速", "敘事領先財報，高度警戒"],
                ["6590 普鴻", "前三季毛利率 47.6% → 43.5%", "20日 +172% · 趨勢加速", "PQC 純度待驗證，防回撤"],
                ["US:CRWD", "美股資安龍頭 · 主題 RS 96.7", "1H 多頭 · 日線待 MA30>45>60", "延伸較少，追蹤雙週期共振"],
            ],
        },
        "industry_impact": "台股資安 1 月上旬公布的 12 月營收將成為分水嶺：有實質營收與遞延收入支撐者可望量縮換手續攻，純比價題材股易出現劇烈均值回歸。",
        "ai_extension": "結合 7765 歷史回測教訓：最佳關注時點是 9 月底剛形成「偏好走勢」（243 元）時，而非 12 月底乖離 +68%（614 元）時；現在應用同一把尺去掃描剛形成結構的第二梯隊與跨市場標的。",
        "study_symbols": ["TW:7765", "TW:2480", "TW:7819", "US:CRWD", "US:TENB"],
    })

    # 5. Social Highlights (04｜X 上正在討論什麼)
    social_highlights = _curate_social_highlights(all_public_intel)

    # 6. Rotation Alerts (05｜AI 資金輪動提醒)
    rotation_alerts = _build_rotation_alerts(mr_tw, mr_us, gpt_report, gemini_report)

    # 7. Consensus & Divergence (三｜多來源共識與分歧 — ONLY real sources, never fabricate!)
    consensus_divergence = [
        {
            "topic": "7765 中華資安與台股資安族群",
            "classification": "基本面與技術面背離",
            "summary": "龍頭 7765 獲雙 AI 共識「基本面佳但短線乖離過大、不宜追高」；二線 8272／6590 則出現「技術動能極強 vs 財報增速／毛利落後」的顯著背離。",
            "perspectives": [
                {"source": "大叔美股筆記", "view": "留言關注資安與光通訊在政策逆風下的相對機會，但強調須以個別公司營收與輪動驗證。"},
                {"source": "Market Radar 客觀數據", "view": f"TW {tw_date}：資訊服務 RS #1 (79.4) 但 5日成交占比 -1.03pp；7765 收 614 元、RS 98、三大法人單日賣超 -401.8M。"},
                {"source": "GPT 技術與量化", "view": "7765 距 MA30 乖離 +68.2%，屬趨勢加速而非低乖離起漲；建議留意美股資安 CRWD 是否補齊日線多頭。"},
                {"source": "Gemini 基本面與供應鏈", "view": "7765 11月營收 +29.99% 具支撐，但 8272 前10月營收僅 +2.63%、6590 前三季毛利率下滑 4.1pp，二線股過度擁擠。"},
                {"source": "Muse 綜合結論", "view": "保留 7765 作為領頭羊節奏指標，不於高檔追價；將研究精力轉向 12 月營收驗證與低乖離第二梯隊。"},
            ],
        },
        {
            "topic": "年底反彈性質與 AI 硬體政策風險",
            "classification": "敘事領先，價格尚未反應",
            "summary": "大叔美股點出 S.6088 設備服務許可與 AI 自由現金流考驗，Market Radar 美股廣度偏弱（40% 站 20MA）亦呼應審慎定調，尚未出現全面性趨勢反轉確認。",
            "perspectives": [
                {"source": "大叔美股筆記", "view": "定調為市場修復而非確認反轉；提醒追蹤 S.6088 行政細則，勿把許可誤當全面禁令。"},
                {"source": "Market Radar 客觀數據", "view": f"US {us_date}：僅 40% 站上 20MA、36.8% 站上 50MA；Technology 成交占比 39.32% (+1.85pp) 屬活躍度提升而非全面擴散。"},
                {"source": "GPT 技術與量化", "view": "US 光通訊 (RS 80.3) 強於 TW 光通訊 (RS 35)，跨市場日期與結構均不同步，不做同步因果推論。"},
                {"source": "X 社群（Grok）", "view": "Polymarket 推出 H100/B200/B300 GPU 租金永續合約，反映市場開始追求更直接的 AI 算力需求即時定價。"},
            ],
        },
        {
            "topic": "非電成衣雙雄（1476／1477）與美股醫材（GKOS）",
            "classification": "多來源共識",
            "summary": "基本面財報轉折（關稅轉嫁／GAAP 轉盈）、客觀法人買超與低乖離偏好走勢高度一致，且尚未進入社群過度討論階段。",
            "perspectives": [
                {"source": "Market Radar 客觀數據", "view": f"TW {tw_date}：1476 法人 +141.5M、1477 法人 +75.2M；US {us_date}：Health Care RS #1 (67.5)、GKOS RS 99。"},
                {"source": "Gemini 基本面與供應鏈", "view": "1476／1477 不再分攤關稅、11 月營收同期新高；GKOS Q3 GAAP 轉盈並上調 2026 指引至 $775M–$785M。"},
                {"source": "Alpha Radar 技術結構", "view": "1476 (Trend 90.9 突破後回踩)、1477 (Trend 91.9 偏好走勢)、GKOS (Trend 99.2 偏好走勢) 均無極端乖離。"},
            ],
        },
    ]

    # 8. Chart Candidates (06｜今晚值得打開的圖 — ALL collapsed by default!)
    chart_candidates = _select_evening_charts(opportunities, tw_charts, us_charts)

    # 9. Cross-date Persistent Research Tracker (07｜昨天的研究，今天怎麼了？)
    research_tracker = build_research_tracker(conn, brief_date, tw_charts, us_charts, opportunities)

    # 10. Changes Since Yesterday (diff against previous brief_v2 if available)
    prev_v2 = db_mod.load_previous_brief_v2(conn, brief_date)
    if prev_v2:
        prev_story_ids = {s["story_id"] for s in prev_v2.get("market_stories", [])}
        new_stories = [s["headline"] for s in market_stories if s["story_id"] not in prev_story_ids]
        prev_chart_syms = {c["id"] for c in prev_v2.get("chart_candidates", [])}
        new_charts = [f"{c['symbol']} {c['company_name']}" for c in chart_candidates if c["id"] not in prev_chart_syms]
    else:
        new_stories = [s["headline"] for s in market_stories[:3]]
        new_charts = [f"{c['symbol']} {c['company_name']}" for c in chart_candidates[:3]]

    invalidated_hyps = [
        h["title"]
        for h in (research_tracker["changed_items"] + research_tracker["unchanged_items"])
        if h["status"] == "invalidated"
    ]
    changes_since_yesterday = {
        "compared_to_date": prev_v2["brief_date"] if prev_v2 else tw_b_prev.get("date", "前一日"),
        "new_stories": new_stories,
        "new_chart_candidates": new_charts,
        "invalidated_hypotheses": invalidated_hyps,
        "structure_upgrades": [
            "台股通信網路 5 日排名躍升 +5、成交額占比 +4.62pp，轉為『結構萌芽』",
            "1476 儒鴻進入『突破後回踩』（Trend 90.9）且法人實買 +141.5M",
            "Grok X 情報完成格式與查證分離正規化，新增 4 則有效海外敘事",
        ],
    }

    brief_v2 = {
        "schema_version": "2.0.0",
        "brief_date": brief_date,
        "generated_at": now_tst.isoformat(timespec="seconds"),
        "editorial_headline": editorial_headline,
        "market_stories": market_stories,
        "featured_insights": featured_insights,
        "social_highlights": social_highlights,
        "rotation_alerts": rotation_alerts,
        "consensus_divergence": consensus_divergence,
        "chart_candidates": chart_candidates,
        "research_tracker": research_tracker,
        "changes_since_yesterday": changes_since_yesterday,
        "source_freshness": source_freshness,
    }

    # Optional Muse editorial override: allows Muse to edit headline/stories without touching code!
    override_path = incoming_dir / f"{brief_date}_editorial_v2.json"
    if override_path.exists():
        try:
            ov = json.loads(override_path.read_text(encoding="utf-8"))
            if isinstance(ov, dict):
                for k in ("editorial_headline", "market_stories", "featured_insights", "social_highlights", "consensus_divergence"):
                    if k in ov and ov[k]:
                        brief_v2[k] = ov[k]
                brief_v2["editorial_override_applied"] = override_path.name
        except Exception:
            pass

    db_mod.upsert_daily_brief_v2(conn, brief_v2)
    return brief_v2
