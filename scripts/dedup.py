#!/usr/bin/env python3
"""
Alpha Radar — Cross-Source Event Deduplication & Clustering.
Ensures 10 reposts of the same research note collapse into 1 event cluster
while keeping all related_sources and preserving earliest first_seen_at.
"""
from __future__ import annotations

import hashlib
import re
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

TRACKING_PARAMS = {
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "fbclid", "igshid", "ref", "s", "t", "si", "feature",
}


def canonicalize_url(url: str) -> str:
    if not url or not isinstance(url, str):
        return ""
    u = url.strip()
    if not u:
        return ""
    try:
        parsed = urlparse(u)
        host = parsed.netloc.lower().replace("www.", "").replace("mobile.", "")
        if host == "twitter.com":
            host = "x.com"
        if host == "youtu.be":
            vid = parsed.path.strip("/")
            return f"https://youtube.com/watch?v={vid}"
        qs = [(k, v) for k, v in parse_qsl(parsed.query) if k.lower() not in TRACKING_PARAMS]
        qs.sort()
        path = parsed.path.rstrip("/")
        return urlunparse((parsed.scheme.lower() or "https", host, path, "", urlencode(qs), ""))
    except Exception:
        return u.lower()


def _normalize_text(text: str) -> str:
    t = re.sub(r"https?://\S+", " ", str(text or "").lower())
    t = re.sub(r"[^\w\u4e00-\u9fff]+", " ", t)
    return re.sub(r"\s+", " ", t).strip()


def _char_ngrams(text: str, n: int = 3) -> set[str]:
    compact = text.replace(" ", "")
    if len(compact) < n:
        return {compact} if compact else set()
    return {compact[i : i + n] for i in range(len(compact) - n + 1)}


def jaccard_similarity(a: str, b: str) -> float:
    na, nb = _char_ngrams(_normalize_text(a)), _char_ngrams(_normalize_text(b))
    if not na or not nb:
        return 0.0
    inter = len(na & nb)
    union = len(na | nb)
    return inter / union if union else 0.0


def compute_event_cluster_id(record: dict[str, Any]) -> str:
    canon_url = canonicalize_url(record.get("source_url", ""))
    pub_day = str(record.get("published_at", ""))[:10]
    sym = str(record.get("symbol", "")).upper().strip()
    themes = ",".join(sorted(str(t) for t in record.get("themes", [])))
    title_norm = _normalize_text(record.get("title", ""))[:60]

    if canon_url:
        seed = f"url|{canon_url}"
    else:
        seed = f"topic|{pub_day}|{sym}|{themes}|{title_norm}"
    digest = hashlib.sha256(seed.encode("utf-8")).hexdigest()[:12]
    return f"evt_{digest}"


def deduplicate_intelligence(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Merges duplicate/reposted intelligence records into canonical events:
    1. Exact canonical URL match -> merge immediately.
    2. Same primary symbol (or same theme) within +/-2 days & title+summary Jaccard >= 0.58 -> merge as repost cluster.
    Preserves earliest published_at and earliest first_seen_at, merges related_sources & related_symbols.
    """
    sorted_recs = sorted(
        records,
        key=lambda r: (str(r.get("published_at", "")), str(r.get("first_seen_at", "")), str(r.get("intelligence_id", ""))),
    )

    clusters: list[dict[str, Any]] = []
    url_index: dict[str, int] = {}

    for rec in sorted_recs:
        item = dict(rec)
        canon = canonicalize_url(item.get("source_url", ""))
        matched_idx: int | None = None

        if canon and canon in url_index:
            matched_idx = url_index[canon]
        else:
            item_text = f"{item.get('title', '')} {item.get('summary', '')}"
            item_sym = str(item.get("symbol", "")).upper().strip()
            item_day = str(item.get("published_at", ""))[:10]
            item_themes = set(item.get("themes", []))

            for idx, existing in enumerate(clusters):
                ex_sym = str(existing.get("symbol", "")).upper().strip()
                ex_day = str(existing.get("published_at", ""))[:10]
                ex_themes = set(existing.get("themes", []))
                same_scope = (item_sym and item_sym == ex_sym) or (not item_sym and bool(item_themes & ex_themes))
                if not same_scope:
                    continue
                if item_day and ex_day and abs(_day_ordinal(item_day) - _day_ordinal(ex_day)) > 2:
                    continue
                sim = jaccard_similarity(item_text, f"{existing.get('title', '')} {existing.get('summary', '')}")
                if sim >= 0.58:
                    matched_idx = idx
                    break

        if matched_idx is None:
            if not item.get("event_cluster_id"):
                item["event_cluster_id"] = compute_event_cluster_id(item)
            item["related_sources"] = list(item.get("related_sources", []))
            clusters.append(item)
            if canon:
                url_index[canon] = len(clusters) - 1
        else:
            base = clusters[matched_idx]
            # Keep earliest timestamps
            if str(item.get("first_seen_at", "")) < str(base.get("first_seen_at", "")):
                base["first_seen_at"] = item["first_seen_at"]
            if str(item.get("published_at", "")) < str(base.get("published_at", "")):
                base["published_at"] = item["published_at"]

            # Record secondary source in related_sources (avoid duplicate entries)
            existing_urls = {canonicalize_url(s.get("url", "")) for s in base.get("related_sources", [])}
            existing_urls.add(canonicalize_url(base.get("source_url", "")))
            if not canon or canon not in existing_urls:
                base.setdefault("related_sources", []).append({
                    "platform": item.get("source_platform", ""),
                    "account": item.get("source_account", ""),
                    "url": item.get("source_url", ""),
                    "published_at": item.get("published_at", ""),
                    "note": f"同事件轉載/交叉報導 ({item.get('intelligence_id')})",
                })

            # Union themes, claims, catalysts, related_symbols
            for list_key in ("sector", "sub_industry", "themes", "key_claims", "catalysts", "bullish_thesis", "bearish_thesis", "risks"):
                merged = list(base.get(list_key, []))
                for v in item.get(list_key, []):
                    if v not in merged:
                        merged.append(v)
                base[list_key] = merged

            ex_rel_syms = {(s.get("market"), s.get("symbol")) for s in base.get("related_symbols", [])}
            for rs in item.get("related_symbols", []):
                key = (rs.get("market"), rs.get("symbol"))
                if key not in ex_rel_syms:
                    base.setdefault("related_symbols", []).append(rs)
                    ex_rel_syms.add(key)

            # Higher confidence if corroborated by independent source
            base["confidence"] = round(min(0.99, max(float(base.get("confidence", 0.5)), float(item.get("confidence", 0.5))) + 0.03), 2)

    return clusters


def _day_ordinal(iso_date: str) -> int:
    try:
        y, m, d = [int(x) for x in iso_date[:10].split("-")]
        return y * 366 + m * 31 + d
    except Exception:
        return 0
