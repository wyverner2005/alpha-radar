#!/usr/bin/env python3
"""
Alpha Radar V2 — Cross-AI Intelligence Normalizer.
Strictly separates:
  1. `schema_completeness` ('complete' | 'partial_normalized' | 'minimal') + `missing_optional_fields`
  2. `claim_status` ('verified' | 'partially_verified' | 'author_opinion' | 'social_rumor' | 'insufficient_data')

NEVER fabricates missing bullish/bearish theses, catalysts, or confidence scores just to pass validation.
Fixes Grok X ingestion where partial optional fields previously forced verification_status='data_missing'.
"""
from __future__ import annotations

import hashlib
import re
from datetime import datetime, timedelta, timezone
from typing import Any

OPTIONAL_ENRICHMENT_FIELDS = (
    "bullish_thesis",
    "bearish_thesis",
    "key_claims",
    "catalysts",
    "risks",
    "sector",
    "sub_industry",
)

CLAIM_STATUS_LABELS = {
    "verified": "已查證",
    "partially_verified": "部分查證",
    "author_opinion": "作者觀點",
    "social_rumor": "社群傳聞",
    "insufficient_data": "資料不足",
}


def _now_tst_iso() -> str:
    return datetime.now(timezone.utc).astimezone(timezone(timedelta(hours=8))).isoformat(timespec="seconds")


def _normalize_evidence(raw_ev: Any, fallback_url: str, fallback_date: str) -> list[dict[str, Any]]:
    if not isinstance(raw_ev, list):
        return []
    out: list[dict[str, Any]] = []
    for item in raw_ev:
        if not isinstance(item, dict):
            continue
        stmt = str(item.get("statement") or item.get("content") or "").strip()
        if not stmt:
            continue
        ft = str(item.get("fact_type") or "author_opinion").strip()
        if ft not in {"raw_fact", "quant_metric", "author_opinion", "ai_inference"}:
            ft = "author_opinion"
        out.append({
            "fact_type": ft,
            "statement": stmt,
            "metric_value": item.get("metric_value"),
            "as_of": item.get("as_of") or fallback_date,
            "source_ref": item.get("source_ref") or item.get("source") or fallback_url or None,
        })
    return out


def _infer_claim_status(rec: dict[str, Any], evidence: list[dict[str, Any]]) -> tuple[str, str]:
    """
    Determines honest claim veracity (`claim_status`) and backward-compatible `verification_status`
    based on actual evidence & source content — NEVER based on missing optional JSON arrays.
    """
    existing_claim = str(rec.get("claim_status") or "").strip()
    if existing_claim in CLAIM_STATUS_LABELS:
        compat_map = {
            "verified": "verified",
            "partially_verified": "partially_verified",
            "author_opinion": "unverified",
            "social_rumor": "unverified",
            "insufficient_data": "data_missing",
        }
        return existing_claim, compat_map[existing_claim]

    verif = str(rec.get("verification_status") or "").strip()
    if verif == "demo_fixture":
        return "author_opinion", "demo_fixture"
    if verif == "verified":
        return "verified", "verified"
    if verif == "refuted":
        return "social_rumor", "refuted"

    note = str(rec.get("data_missing_note") or "")
    summary = str(rec.get("summary") or "").strip()
    title = str(rec.get("title") or "").strip()

    # Check if the ONLY reason it was marked data_missing was schema normalization (Grok partial fields)
    schema_only_note = ("缺 schema 欄位" in note) or ("正規化補空值" in note)
    explicit_unverified_assertion = (
        "treat as author assertion" in note.lower()
        or "independent on-chain verification" in note.lower()
        or "not performed" in note.lower()
    )
    content_truly_missing = (
        (not summary and not title)
        or "未提供公開字幕軌" in note
        or "說明欄不含節目議程" in note
    )

    if content_truly_missing:
        return "insufficient_data", "unverified"
    if explicit_unverified_assertion:
        return "social_rumor", "unverified"

    fact_types = {e.get("fact_type") for e in evidence}
    has_named_quant = any(
        e.get("fact_type") == "quant_metric" and any(
            k in str(e.get("statement", "") + " " + str(e.get("source_ref", ""))).lower()
            for k in ("dwf", "redstone", "defillama", "filing", "sec", "govinfo", "market radar", "official")
        )
        for e in evidence
    )
    has_raw_fact = "raw_fact" in fact_types
    has_quant = "quant_metric" in fact_types
    has_opinion = "author_opinion" in fact_types

    if verif == "partially_verified" or has_named_quant or (has_raw_fact and has_quant):
        return "partially_verified", "partially_verified"
    if has_raw_fact and not schema_only_note and verif != "data_missing":
        return "partially_verified", "partially_verified"
    if has_raw_fact and has_opinion:
        return "partially_verified", "partially_verified"
    if has_opinion or summary:
        return "author_opinion", "unverified"

    return "insufficient_data", "data_missing"


def normalize_intelligence_record(raw: dict[str, Any]) -> dict[str, Any]:
    """
    Normalizes Grok / GPT / Muse / YouTube intelligence JSON into v1.1.0 (backward-compatible with v1.0.0)
    WITHOUT fabricating missing research fields.
    """
    rec = dict(raw)
    now_tst = _now_tst_iso()
    pub_at = str(rec.get("published_at") or now_tst)
    pub_day = pub_at[:10] if len(pub_at) >= 10 else now_tst[:10]

    # Map native Grok keys without losing original metadata
    if not rec.get("source_account") and rec.get("author"):
        rec["source_account"] = str(rec["author"])
    if not rec.get("intelligence_id"):
        seed = str(rec.get("id") or rec.get("source_url") or rec.get("title") or now_tst)
        h = hashlib.sha1(seed.encode("utf-8")).hexdigest()[:8]
        rep = str(rec.get("reporter_ai") or "ai").lower()
        rec["intelligence_id"] = f"intel_{pub_day.replace('-', '')}_{rep}_{h}"

    rec["schema_version"] = "1.0.0"  # Keep 1.0.0 compatibility for V1 validator while attaching V2 metadata
    rec.setdefault("source_platform", "Other")
    rec.setdefault("source_account", "未知來源")
    rec.setdefault("source_type", "social_post")
    rec.setdefault("source_url", "")
    rec["published_at"] = pub_at
    rec.setdefault("collected_at", now_tst)
    rec.setdefault("first_seen_at", rec["collected_at"])
    rec.setdefault("reporter_ai", "Manual")
    rec.setdefault("market", "CROSS_MARKET")
    rec.setdefault("exchange", "")
    rec.setdefault("symbol", "")
    rec.setdefault("tradingview_symbol", "")
    rec.setdefault("company_name", "")
    rec.setdefault("title", "")
    rec.setdefault("summary", "")
    rec.setdefault("related_symbols", [])
    rec.setdefault("related_sources", [])
    rec.setdefault("access_level", "summary_only" if rec["source_platform"] in {"Vocus", "Substack"} else "public")

    # Normalize evidence entries (supports Grok's `content` & `source` aliases)
    evidence = _normalize_evidence(rec.get("evidence"), rec.get("source_url", ""), pub_day)
    rec["evidence"] = evidence

    # Track genuinely missing optional fields WITHOUT fabricating content
    missing_opt: list[str] = []
    for f in OPTIONAL_ENRICHMENT_FIELDS:
        val = rec.get(f)
        if not isinstance(val, list) or len(val) == 0:
            rec[f] = []
            missing_opt.append(f)

    if not isinstance(rec.get("themes"), list):
        rec["themes"] = []

    # Cleanly separate format completeness from claim veracity
    if len(missing_opt) == 0:
        schema_completeness = "complete"
    elif len(missing_opt) <= 4:
        schema_completeness = "partial_normalized"
    else:
        schema_completeness = "minimal"

    claim_status, compat_verif = _infer_claim_status(rec, evidence)
    rec["claim_status"] = claim_status
    rec["claim_status_label"] = CLAIM_STATUS_LABELS.get(claim_status, claim_status)
    rec["schema_completeness"] = schema_completeness
    rec["missing_optional_fields"] = missing_opt
    rec["verification_status"] = compat_verif

    # Confidence: never leave misleading 0.0 when evidence exists, and never fabricate high certainty
    raw_conf = rec.get("confidence")
    if not isinstance(raw_conf, (int, float)) or float(raw_conf) <= 0.0:
        if claim_status == "verified":
            rec["confidence"] = 0.85
        elif claim_status == "partially_verified":
            rec["confidence"] = 0.68
        elif claim_status == "author_opinion":
            rec["confidence"] = 0.52
        elif claim_status == "social_rumor":
            rec["confidence"] = 0.35
        else:
            rec["confidence"] = 0.25
        rec["confidence_is_estimated"] = True
    else:
        rec["confidence"] = round(max(0.0, min(1.0, float(raw_conf))), 2)

    # Clarify data_missing_note so schema normalization is never confused with missing news facts
    note = str(rec.get("data_missing_note") or "")
    if "缺 schema 欄位" in note:
        rec["data_missing_note"] = (
            f"格式備註：原始來源未提供 {', '.join(missing_opt[:4])} 等選填欄位（系統未虛構補字）；"
            f"消息查證獨立歸類為「{rec['claim_status_label']}」。"
        )

    return rec
