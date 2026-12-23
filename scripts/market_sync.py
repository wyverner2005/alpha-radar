#!/usr/bin/env python3
"""
Alpha Radar — Real Market Data & RS Scanner Synchronizer.
Reuses Market Radar's existing real JSON/chart shards (local sibling repo first, live GitHub Pages fallback)
and RS Scanner's live scanner-events / steady-expansion / watchlists JSON.
Never fabricates or interpolates missing candles.
"""
from __future__ import annotations

import json
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
LOCAL_MARKET_RADAR = ROOT.parent / "market-radar" / "site" / "data"
MR_BASE_URL = "https://wyverner2005.github.io/market-radar/data"
KP_BASE_URL = "https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone"
RS_STOCK_PROXY = "https://rs-stock-proxy.wyverner2005.workers.dev"


def _fetch_json_url(url: str, timeout: int = 15) -> Any | None:
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "AlphaRadar/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def load_market_radar_json(rel_path: str) -> Any | None:
    local_file = LOCAL_MARKET_RADAR / rel_path
    if local_file.exists():
        return json.loads(local_file.read_text(encoding="utf-8"))
    return _fetch_json_url(f"{MR_BASE_URL}/{rel_path}")


def load_rs_scanner_json(filename: str) -> Any | None:
    # Check local scratch or sibling checkout if present, else live GitHub Pages
    candidates = [
        ROOT.parent / "knowledge-planet" / "trading-in-the-zone" / filename,
    ]
    for c in candidates:
        if c.exists():
            return json.loads(c.read_text(encoding="utf-8"))
    return _fetch_json_url(f"{KP_BASE_URL}/{filename}")


def load_all_market_charts(market: str, shard_count: int = 16) -> dict[str, dict[str, Any]]:
    """Loads all real K-line shards s0..s{N-1}.json from Market Radar without redundant downloads."""
    merged: dict[str, dict[str, Any]] = {}
    m = market.lower()
    for s in range(shard_count):
        data = load_market_radar_json(f"charts/{m}/s{s}.json")
        if isinstance(data, dict):
            merged.update(data)
    return merged


def backfill_1h_from_proxy(yahoo_symbol: str) -> list[list[Any]] | None:
    """
    Optional on-demand 1H backfill via RS Scanner's Cloudflare Worker Proxy for newly selected
    candidates that lack pre-cached 1H data. Returns real bars only, or None on failure.
    """
    url = f"{RS_STOCK_PROXY}/?symbol={urllib.parse.quote(yahoo_symbol)}&interval=1h"
    data = _fetch_json_url(url, timeout=10)
    if not isinstance(data, dict) or not data.get("ok"):
        return None
    candles = data.get("candles") or []
    if not candles:
        return None
    out = []
    for c in candles:
        ts_sec = int(c["time"] // 1000) if c.get("time", 0) > 1e11 else int(c.get("time", 0))
        out.append([ts_sec, float(c["open"]), float(c["high"]), float(c["low"]), float(c["close"]), float(c.get("volume") or 0)])
    return out


def compute_1h_coverage(stocks: list[dict[str, Any]], charts: dict[str, dict[str, Any]]) -> dict[str, Any]:
    total = len(stocks)
    with_1h = 0
    for s in stocks:
        c = charts.get(s["code"], {})
        if c.get("h1") and len(c["h1"]) >= 30:
            with_1h += 1
    pct = round((with_1h / total) * 100.0, 1) if total else 0.0
    return {"total_symbols": total, "with_1h": with_1h, "coverage_pct": pct}
