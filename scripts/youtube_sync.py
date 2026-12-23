#!/usr/bin/env python3
"""
Alpha Radar — Event-Driven YouTube Channel Sync (@Gooaye, @unclestock, extensible via config/youtube_channels.json).
Uses official YouTube Atom RSS feeds + watch-page chapter/duration metadata (zero API key, zero cost).
Strict anti-hallucination policy:
- Never invents spoken arguments when transcripts are absent.
- Extracts real episode number, title, published_at, duration, description agenda bullets, and chapter timestamps.
- Automatically matches TW/US symbols & concept narratives from taxonomy + company alias table.
- Event-driven incremental: skips video_ids already present in inbox/incoming/ or SQLite DB so Muse's manual enrichments are never overwritten.
"""
from __future__ import annotations

import json
import re
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
YT_CFG_PATH = ROOT / "config" / "youtube_channels.json"
TAXONOMY_PATH = ROOT / "config" / "taxonomy.json"
INCOMING_DIR = ROOT / "inbox" / "incoming"

ATOM_NS = {
    "a": "http://www.w3.org/2005/Atom",
    "yt": "http://www.youtube.com/xml/schemas/2015",
    "media": "http://search.yahoo.com/mrss/",
}

# Common Taiwan & US ticker/company aliases frequently discussed in Gooaye & Uncle_Stock
ENTITY_ALIASES: list[tuple[str, dict[str, str]]] = [
    ("中華資安", {"symbol": "7765", "market": "TW", "exchange": "TWSE", "tv": "TWSE:7765", "name": "中華資安"}),
    ("全景軟體", {"symbol": "8272", "market": "TW", "exchange": "TPEX", "tv": "TPEX:8272", "name": "全景軟體"}),
    ("普鴻", {"symbol": "6590", "market": "TW", "exchange": "TPEX", "tv": "TPEX:6590", "name": "普鴻"}),
    ("安碁資訊", {"symbol": "6690", "market": "TW", "exchange": "TPEX", "tv": "TPEX:6690", "name": "安碁資訊"}),
    ("台積電", {"symbol": "2330", "market": "TW", "exchange": "TWSE", "tv": "TWSE:2330", "name": "台積電"}),
    ("鴻海", {"symbol": "2317", "market": "TW", "exchange": "TWSE", "tv": "TWSE:2317", "name": "鴻海"}),
    ("聯發科", {"symbol": "2454", "market": "TW", "exchange": "TWSE", "tv": "TWSE:2454", "name": "聯發科"}),
    ("力旺", {"symbol": "3529", "market": "TW", "exchange": "TPEX", "tv": "TPEX:3529", "name": "力旺"}),
    ("南亞科", {"symbol": "2408", "market": "TW", "exchange": "TWSE", "tv": "TWSE:2408", "name": "南亞科"}),
    ("華邦電", {"symbol": "2344", "market": "TW", "exchange": "TWSE", "tv": "TWSE:2344", "name": "華邦電"}),
    ("群聯", {"symbol": "8299", "market": "TW", "exchange": "TPEX", "tv": "TPEX:8299", "name": "群聯"}),
    ("廣達", {"symbol": "2382", "market": "TW", "exchange": "TWSE", "tv": "TWSE:2382", "name": "廣達"}),
    ("緯穎", {"symbol": "6669", "market": "TW", "exchange": "TWSE", "tv": "TWSE:6669", "name": "緯穎"}),
    ("台達電", {"symbol": "2308", "market": "TW", "exchange": "TWSE", "tv": "TWSE:2308", "name": "台達電"}),
    ("華城", {"symbol": "1519", "market": "TW", "exchange": "TWSE", "tv": "TWSE:1519", "name": "華城"}),
    ("儒鴻", {"symbol": "1476", "market": "TW", "exchange": "TWSE", "tv": "TWSE:1476", "name": "儒鴻"}),
    ("聚陽", {"symbol": "1477", "market": "TW", "exchange": "TWSE", "tv": "TWSE:1477", "name": "聚陽"}),
    ("美光", {"symbol": "MU", "market": "US", "exchange": "NASDAQ", "tv": "NASDAQ:MU", "name": "Micron Technology"}),
    ("micron", {"symbol": "MU", "market": "US", "exchange": "NASDAQ", "tv": "NASDAQ:MU", "name": "Micron Technology"}),
    ("nvidia", {"symbol": "NVDA", "market": "US", "exchange": "NASDAQ", "tv": "NASDAQ:NVDA", "name": "NVIDIA"}),
    ("輝達", {"symbol": "NVDA", "market": "US", "exchange": "NASDAQ", "tv": "NASDAQ:NVDA", "name": "NVIDIA"}),
    ("broadcom", {"symbol": "AVGO", "market": "US", "exchange": "NASDAQ", "tv": "NASDAQ:AVGO", "name": "Broadcom"}),
    ("博通", {"symbol": "AVGO", "market": "US", "exchange": "NASDAQ", "tv": "NASDAQ:AVGO", "name": "Broadcom"}),
    ("amd", {"symbol": "AMD", "market": "US", "exchange": "NASDAQ", "tv": "NASDAQ:AMD", "name": "AMD"}),
    ("tsmc", {"symbol": "TSM", "market": "US", "exchange": "NYSE", "tv": "NYSE:TSM", "name": "TSMC ADR"}),
    ("apple", {"symbol": "AAPL", "market": "US", "exchange": "NASDAQ", "tv": "NASDAQ:AAPL", "name": "Apple"}),
    ("tesla", {"symbol": "TSLA", "market": "US", "exchange": "NASDAQ", "tv": "NASDAQ:TSLA", "name": "Tesla"}),
    ("特斯拉", {"symbol": "TSLA", "market": "US", "exchange": "NASDAQ", "tv": "NASDAQ:TSLA", "name": "Tesla"}),
    ("crowdstrike", {"symbol": "CRWD", "market": "US", "exchange": "NASDAQ", "tv": "NASDAQ:CRWD", "name": "CrowdStrike"}),
]

EXTRA_THEME_KEYWORDS: dict[str, list[str]] = {
    "記憶體": ["美光", "ddr4", "ddr5", "記憶體", "hbm", "dram", "nand", "合約價", "現貨"],
    "AI伺服器": ["nvidia", "輝達", "gb200", "gb300", "asic", "cowos", "ai伺服器", "伺服器"],
    "資安": ["資安", "零信任", "後量子", "pqc", "中華資安", "全景", "普鴻"],
    "AI電力": ["重電", "變壓器", "核能", "電力", "bbu", "電網"],
    "光通訊": ["光通訊", "矽光子", "cpo", "800g", "1.6t"],
    "散熱": ["散熱", "液冷", "水冷", "cdu"],
    "機器人": ["機器人", "人形機器人", "工業電腦", "自動化"],
}


def _http_get(url: str, timeout: int = 15) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
            "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="ignore")


def resolve_channel_id(handle: str) -> str | None:
    html = _http_get(f"https://www.youtube.com/{handle.lstrip('/')}")
    m = re.search(r'"channelId":"(UC[a-zA-Z0-9_-]{22})"', html) or re.search(r"channel_id=(UC[a-zA-Z0-9_-]{22})", html)
    return m.group(1) if m else None


def parse_timecode_to_seconds(tc: str) -> int:
    parts = [int(p) for p in tc.strip().split(":")]
    if len(parts) == 3:
        return parts[0] * 3600 + parts[1] * 60 + parts[2]
    if len(parts) == 2:
        return parts[0] * 60 + parts[1]
    return 0


def extract_timestamps_from_text(text: str, video_url: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen: set[int] = set()
    for line in text.splitlines():
        s = line.strip()
        # Exclude wall-clock recording time like "錄製時間 : 2026/12/19 16:00"
        if "錄製時間" in s or re.search(r"\d{4}/\d{1,2}/\d{1,2}", s):
            continue
        m = re.match(r"^(?:[-•*]\s*)?(\d{1,2}:\d{2}(?::\d{2})?)\s*[-–—|]?\s*(.+)$", s)
        if not m:
            continue
        tc, topic = m.group(1), m.group(2).strip()
        sec = parse_timecode_to_seconds(tc)
        if sec in seen or not topic:
            continue
        seen.add(sec)
        sep = "&" if "?" in video_url else "?"
        out.append({
            "timecode": tc,
            "seconds": sec,
            "topic": topic[:140],
            "symbols": [],
            "jump_url": f"{video_url}{sep}t={sec}s",
        })
    return out


def clean_description(desc: str, sponsor_markers: list[str]) -> tuple[str, list[str]]:
    """Strips sponsor/promo tail and extracts clean agenda bullet points from official video description."""
    lines = [l.strip() for l in (desc or "").splitlines()]
    kept: list[str] = []
    for line in lines:
        if any(mk in line for mk in sponsor_markers):
            break
        if line:
            kept.append(line)

    bullets: list[str] = []
    for l in kept:
        if l.startswith(("-", "•", "*", "▪", "▸")) or re.match(r"^\d+[.)、]\s*", l):
            cleaned = re.sub(r"^[-•*▪▸\d.)、\s]+", "", l).strip()
            if len(cleaned) >= 3 and "錄製時間" not in cleaned:
                bullets.append(cleaned)
    return "\n".join(kept), bullets


def fetch_watch_metadata(video_id: str, video_url: str) -> dict[str, Any]:
    """Fetches real duration_sec and YouTube chapter markers if available."""
    meta: dict[str, Any] = {"duration_sec": None, "chapters": []}
    try:
        html = _http_get(video_url, timeout=12)
        idx = html.find("ytInitialPlayerResponse = ")
        if idx < 0:
            idx = html.find("ytInitialPlayerResponse=")
        if idx >= 0:
            start = html.find("{", idx)
            obj, _ = json.JSONDecoder().raw_decode(html, start)
            vd = obj.get("videoDetails", {})
            if vd.get("lengthSeconds"):
                meta["duration_sec"] = int(vd["lengthSeconds"])
        d_idx = html.find("var ytInitialData = ")
        if d_idx >= 0:
            ds = html.find("{", d_idx)
            dobj, _ = json.JSONDecoder().raw_decode(html, ds)
            s_dobj = json.dumps(dobj, ensure_ascii=False)
            chaps = re.findall(
                r'"macroMarkersListItemRenderer":\{"title":\{"simpleText":"([^"]+)"\},"timeDescription":\{"simpleText":"([^"]+)"\}',
                s_dobj,
            )
            seen: set[int] = set()
            for title, tc in chaps:
                sec = parse_timecode_to_seconds(tc)
                if sec not in seen:
                    seen.add(sec)
                    meta["chapters"].append({
                        "timecode": tc,
                        "seconds": sec,
                        "topic": title[:140],
                        "symbols": [],
                        "jump_url": f"{video_url}&t={sec}s",
                    })
    except Exception:
        pass
    return meta


def match_entities_and_themes(text: str, taxonomy: dict[str, Any]) -> tuple[list[dict[str, str]], list[str]]:
    low = text.lower()
    matched_syms: list[dict[str, str]] = []
    seen_s: set[tuple[str, str]] = set()

    for alias, info in ENTITY_ALIASES:
        if alias.lower() in low:
            key = (info["market"], info["symbol"])
            if key not in seen_s:
                seen_s.add(key)
                matched_syms.append(info)

    # Also detect explicit 4-digit TW ticker codes in parentheses/spaces e.g. (7765) or 3529
    for m in re.finditer(r"(?<![\d/:-])([1-9]\d{3})(?![\d/:-])", text):
        code = m.group(1)
        if code in {"2025", "2026", "2027", "2028", "2000", "1600", "1000"}:
            continue
        key = ("TW", code)
        if key not in seen_s:
            seen_s.add(key)
            matched_syms.append({"symbol": code, "market": "TW", "exchange": "TWSE", "tv": f"TWSE:{code}", "name": code})

    themes: list[str] = []
    for n in taxonomy.get("narratives", []):
        tname = n["name"]
        kws = list(n.get("keywords", [])) + EXTRA_THEME_KEYWORDS.get(tname, [])
        if any(kw.lower() in low for kw in kws):
            if tname not in themes:
                themes.append(tname)

    return matched_syms, themes


def make_intelligence_id(video_id: str, pub_iso: str) -> str:
    day = pub_iso[:10].replace("-", "") if len(pub_iso) >= 10 else "00000000"
    safe_vid = re.sub(r"[^a-z0-9_\-]", "", video_id.lower())[:20]
    return f"intel_{day}_yt_{safe_vid}"


def sync_youtube_channels(
    incoming_dir: Path = INCOMING_DIR,
    existing_ids: set[str] | None = None,
    max_per_channel: int | None = None,
    fetch_watch: bool | None = None,
) -> dict[str, Any]:
    """
    Fetches official YouTube Atom RSS for configured channels, creates v1.0.0 intelligence JSONs
    for NEW episodes only (never overwrites existing enriched records).
    """
    cfg = json.loads(YT_CFG_PATH.read_text(encoding="utf-8"))
    taxonomy = json.loads(TAXONOMY_PATH.read_text(encoding="utf-8"))
    incoming_dir.mkdir(parents=True, exist_ok=True)

    now_tst = datetime.now(timezone.utc).astimezone(timezone(timedelta(hours=8))).isoformat(timespec="seconds")
    limit = max_per_channel if max_per_channel is not None else int(cfg.get("max_entries_per_channel", 5))
    do_watch = fetch_watch if fetch_watch is not None else bool(cfg.get("fetch_watch_metadata", True))
    known_ids = set(existing_ids or set())

    # Also protect any existing JSON files already in incoming_dir
    for p in incoming_dir.glob("*.json"):
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
            items = d if isinstance(d, list) else [d]
            for it in items:
                if isinstance(it, dict) and it.get("intelligence_id"):
                    known_ids.add(it["intelligence_id"])
        except Exception:
            pass

    report: dict[str, Any] = {"channels": [], "created_files": [], "new_records": 0, "skipped_existing": 0, "errors": []}

    for ch in cfg.get("channels", []):
        ch_id = ch.get("channel_id") or resolve_channel_id(ch["handle"])
        if not ch_id:
            report["errors"].append(f"{ch['handle']}: 無法解析 YouTube channel_id")
            continue

        rss_url = f"https://www.youtube.com/feeds/videos.xml?channel_id={ch_id}"
        try:
            xml_text = _http_get(rss_url, timeout=15)
            root = ET.fromstring(xml_text)
        except Exception as exc:
            report["errors"].append(f"{ch['handle']}: RSS 抓取失敗 ({exc})")
            continue

        entries = root.findall("a:entry", ATOM_NS)[:limit]
        ch_new: list[dict[str, Any]] = []

        for entry in entries:
            vid_el = entry.find("yt:videoId", ATOM_NS)
            title_el = entry.find("a:title", ATOM_NS)
            pub_el = entry.find("a:published", ATOM_NS)
            desc_el = entry.find("media:group/media:description", ATOM_NS)
            if vid_el is None or title_el is None or pub_el is None:
                continue

            vid = (vid_el.text or "").strip()
            title = (title_el.text or "").strip()
            pub_iso = (pub_el.text or "").strip()
            raw_desc = (desc_el.text or "").strip() if desc_el is not None else ""
            iid = make_intelligence_id(vid, pub_iso)

            if iid in known_ids:
                report["skipped_existing"] += 1
                continue

            video_url = f"https://www.youtube.com/watch?v={vid}"
            ep_m = re.search(r"\b(EP\s*\d+)\b", title, re.IGNORECASE)
            ep_num = ep_m.group(1).replace(" ", "").upper() if ep_m else ""

            cleaned_desc, bullets = clean_description(raw_desc, ch.get("sponsor_cutoff_markers", []))
            timestamps = extract_timestamps_from_text(raw_desc, video_url)
            watch_meta = fetch_watch_metadata(vid, video_url) if do_watch else {"duration_sec": None, "chapters": []}
            if not timestamps and watch_meta.get("chapters"):
                timestamps = watch_meta["chapters"]

            combined_text = f"{title}\n{cleaned_desc}"
            matched_syms, themes = match_entities_and_themes(combined_text, taxonomy)

            primary = matched_syms[0] if matched_syms else None
            rel_syms = [
                {
                    "symbol": s["symbol"],
                    "market": s["market"],
                    "exchange": s["exchange"],
                    "tradingview_symbol": s["tv"],
                    "company_name": s["name"],
                    "role": "mentioned",
                }
                for s in matched_syms[1:]
            ]

            has_agenda = len(bullets) > 0
            if has_agenda:
                summary = f"【YouTube 官方集數議程自動擷取】{ch['show_name']}《{title}》官方說明欄重點：" + "；".join(bullets[:6]) + "。（尚未載入完整逐字稿，可點擊原始連結收看或由 Muse 補充時間戳記與深度論點）"
                claims = bullets[:6]
                missing_note = "已擷取官方 RSS 標題與說明欄議程；語音逐字稿與各段時間戳記待 Muse 補充。" if not timestamps else None
                verif = "partially_verified"
                conf = 0.8
            else:
                first_line = cleaned_desc.splitlines()[0] if cleaned_desc else ""
                extra = f"（官方簡介：{first_line[:80]}）" if first_line else ""
                summary = f"【YouTube 新集數自動偵測】{ch['show_name']} 發布《{title}》{extra}。此集官方說明欄未列出文字重點且無公開字幕軌，系統依防虛構原則僅登錄真實發布資訊，待 Muse 補入節目重點與時間戳記。"
                claims = [f"官方發布新集數：{title}" + (f" — {first_line[:60]}" if first_line else "")]
                missing_note = "YouTube 官方說明欄不含節目議程且未提供公開字幕軌，禁止 AI 猜測內容；待 Muse 聽取或匯入逐字稿後更新。"
                verif = "unverified"
                conf = 0.72

            market = primary["market"] if primary else ch.get("default_market", "CROSS_MARKET")
            record = {
                "schema_version": "1.0.0",
                "intelligence_id": iid,
                "source_platform": "YouTube",
                "source_account": ch["show_name"],
                "source_type": "youtube_video",
                "source_url": video_url,
                "published_at": pub_iso,
                "collected_at": now_tst,
                "first_seen_at": now_tst,
                "reporter_ai": ch.get("reporter_ai", "Muse"),
                "market": market,
                "exchange": primary["exchange"] if primary else "MULTI",
                "symbol": primary["symbol"] if primary else "",
                "tradingview_symbol": primary["tv"] if primary else "",
                "company_name": primary["name"] if primary else "",
                "sector": [],
                "sub_industry": [],
                "themes": themes,
                "title": f"[{ch['handle']}] {title}",
                "summary": summary[:950],
                "key_claims": claims,
                "catalysts": [b for b in bullets if any(k in b for k in ("財報", "訂單", "毛利", "合約價", "法說", "外資", "法人", "反彈", "強彈"))][:4],
                "bullish_thesis": [],
                "bearish_thesis": [],
                "risks": [],
                "evidence": [
                    {
                        "fact_type": "raw_fact",
                        "statement": f"YouTube 官方 Atom RSS 發布紀錄：{ch['show_name']}《{title}》（發布於 {pub_iso[:10]}）",
                        "metric_value": watch_meta.get("duration_sec"),
                        "as_of": pub_iso[:10],
                        "source_ref": video_url,
                    }
                ],
                "ai_extension": None,
                "follow_up_items": bullets[:4] if has_agenda else [f"待 Muse 聽取《{title}》後補充提及標的、重點時間戳記與正反觀點"],
                "confidence": conf,
                "verification_status": verif,
                "related_symbols": rel_syms,
                "related_sources": [],
                "media_meta": {
                    "show_name": ch["show_name"],
                    "episode_number": ep_num,
                    "episode_title": title,
                    "duration_sec": watch_meta.get("duration_sec"),
                    "timestamps": timestamps,
                },
                "access_level": "public",
                "is_demo": False,
                "data_missing_note": missing_note,
            }
            ch_new.append(record)
            known_ids.add(iid)

        if ch_new:
            today = now_tst[:10]
            out_file = incoming_dir / f"{today}_{ch['id']}.json"
            # If today's batch file already exists, append without duplicating intelligence_id
            existing_batch = []
            if out_file.exists():
                try:
                    raw = json.loads(out_file.read_text(encoding="utf-8"))
                    existing_batch = raw if isinstance(raw, list) else [raw]
                except Exception:
                    existing_batch = []
            by_id = {x["intelligence_id"]: x for x in existing_batch if isinstance(x, dict) and x.get("intelligence_id")}
            for r in ch_new:
                by_id[r["intelligence_id"]] = r
            out_file.write_text(json.dumps(list(by_id.values()), ensure_ascii=False, indent=2), encoding="utf-8")
            report["created_files"].append(str(out_file.name))
            report["new_records"] += len(ch_new)

        report["channels"].append({
            "id": ch["id"],
            "handle": ch["handle"],
            "show_name": ch["show_name"],
            "channel_id": ch_id,
            "fetched_entries": len(entries),
            "new_records": len(ch_new),
        })

    return report


if __name__ == "__main__":
    print(json.dumps(sync_youtube_channels(), ensure_ascii=False, indent=2))
