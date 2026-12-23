#!/usr/bin/env python3
"""
Alpha Radar — Manual Import Helper for Muse & User.
Converts pasted URL, Markdown note, plain text, Podcast/YouTube notes, or JSON
into a validated v1.0.0 intelligence JSON file under inbox/incoming/.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INCOMING_DIR = ROOT / "inbox" / "incoming"


def build_manual_record(
    *,
    title: str,
    summary: str,
    source_platform: str = "Manual",
    source_account: str = "個人研究筆記",
    source_type: str = "manual_note",
    source_url: str = "",
    market: str = "TW",
    symbol: str = "",
    company_name: str = "",
    themes: list[str] | None = None,
    sector: list[str] | None = None,
    access_level: str = "public",
    reporter_ai: str = "Manual",
) -> dict:
    now = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
    h = hashlib.sha1(f"{now}|{title}|{symbol}".encode("utf-8")).hexdigest()[:8]
    day = now[:10].replace("-", "")
    sym_u = symbol.upper().strip()
    exch = "TWSE" if market == "TW" and sym_u else "NASDAQ" if market == "US" and sym_u else "BINANCE" if market == "CRYPTO" and sym_u else "N/A"
    tv = f"{exch}:{sym_u}" if sym_u and exch != "N/A" else ""

    if source_platform in {"Vocus", "Substack"} and access_level == "public":
        access_level = "summary_only"

    return {
        "schema_version": "1.0.0",
        "intelligence_id": f"intel_{day}_manual_{h}",
        "source_platform": source_platform,
        "source_account": source_account,
        "source_type": source_type,
        "source_url": source_url,
        "published_at": now,
        "collected_at": now,
        "first_seen_at": now,
        "reporter_ai": reporter_ai,
        "market": market,
        "exchange": exch,
        "symbol": sym_u,
        "tradingview_symbol": tv,
        "company_name": company_name,
        "sector": sector or [],
        "sub_industry": [],
        "themes": themes or [],
        "title": title,
        "summary": summary[:950],
        "key_claims": [summary[:240]],
        "catalysts": [],
        "bullish_thesis": [],
        "bearish_thesis": [],
        "risks": [],
        "evidence": [{"fact_type": "author_opinion", "statement": summary[:280], "metric_value": None, "as_of": now[:10], "source_ref": source_url or source_account}],
        "ai_extension": None,
        "follow_up_items": [],
        "confidence": 0.7,
        "verification_status": "unverified",
        "related_symbols": [],
        "related_sources": [],
        "media_meta": None,
        "access_level": access_level,
        "is_demo": False,
        "data_missing_note": None,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="匯入手動筆記、網址、Markdown 或 JSON 至 Alpha Radar inbox/incoming/")
    parser.add_argument("--title", required=True)
    parser.add_argument("--summary", required=True)
    parser.add_argument("--platform", default="Manual")
    parser.add_argument("--account", default="個人研究筆記")
    parser.add_argument("--type", default="manual_note")
    parser.add_argument("--url", default="")
    parser.add_argument("--market", default="TW")
    parser.add_argument("--symbol", default="")
    parser.add_argument("--company", default="")
    parser.add_argument("--themes", default="", help="逗號分隔題材，例如 資安,AI電力")
    parser.add_argument("--access", default="public", choices=["public", "summary_only", "private_only"])
    args = parser.parse_args()

    rec = build_manual_record(
        title=args.title,
        summary=args.summary,
        source_platform=args.platform,
        source_account=args.account,
        source_type=args.type,
        source_url=args.url,
        market=args.market,
        symbol=args.symbol,
        company_name=args.company,
        themes=[t.strip() for t in args.themes.split(",") if t.strip()],
        access_level=args.access,
    )
    if rec["access_level"] == "private_only":
        out_dir = ROOT / "inbox" / "private"
    else:
        out_dir = INCOMING_DIR
    out_dir.mkdir(parents=True, exist_ok=True)
    out_file = out_dir / f"{rec['intelligence_id']}.json"
    out_file.write_text(json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Saved: {out_file}")


if __name__ == "__main__":
    main()
