#!/usr/bin/env python3
"""
Alpha Radar — Schema Validation & Pre-Publish Privacy / Paywall Guard.
Zero external dependencies (Python 3.12 stdlib).
"""
from __future__ import annotations

import re
from datetime import datetime
from typing import Any

INTEL_REQUIRED_FIELDS = [
    "schema_version",
    "intelligence_id",
    "source_platform",
    "source_account",
    "source_type",
    "source_url",
    "published_at",
    "collected_at",
    "first_seen_at",
    "reporter_ai",
    "market",
    "exchange",
    "symbol",
    "tradingview_symbol",
    "company_name",
    "sector",
    "sub_industry",
    "themes",
    "title",
    "summary",
    "key_claims",
    "catalysts",
    "bullish_thesis",
    "bearish_thesis",
    "risks",
    "evidence",
    "confidence",
    "verification_status",
    "related_symbols",
    "related_sources",
    "access_level",
]

VALID_PLATFORMS = {
    "X", "Threads", "Facebook", "Instagram", "Podcast", "YouTube",
    "Substack", "Vocus", "MarketRadar", "RSScanner", "GPT", "Gemini",
    "Manual", "Other",
}
VALID_SOURCE_TYPES = {
    "social_post", "podcast_episode", "youtube_video", "subscription_summary",
    "quant_signal", "technical_event", "ai_research", "manual_note",
}
VALID_REPORTERS = {"Grok", "Muse", "GPT", "Gemini", "MarketRadar", "RSScanner", "Manual"}
VALID_MARKETS = {"TW", "US", "CRYPTO", "CROSS_MARKET", "MACRO"}
VALID_VERIFICATION = {
    "unverified", "partially_verified", "verified", "refuted", "data_missing", "demo_fixture",
}
VALID_ACCESS = {"public", "summary_only", "private_only"}
VALID_FACT_TYPES = {"raw_fact", "quant_metric", "author_opinion", "ai_inference"}

FORBIDDEN_PUBLIC_KEYS = {
    "raw_full_text",
    "full_article",
    "paid_content",
    "paid_screenshot",
    "private_notes",
    "personal_journal",
    "api_key",
    "access_token",
    "refresh_token",
    "client_secret",
    "drive_credentials",
}

SECRET_PATTERNS = [
    re.compile(r"AIza[0-9A-Za-z_\-]{20,}"),
    re.compile(r"ghp_[0-9A-Za-z]{20,}"),
    re.compile(r"github_pat_[0-9A-Za-z_]{20,}"),
    re.compile(r"sk-[0-9A-Za-z]{20,}"),
    re.compile(r"ya29\.[0-9A-Za-z_\-]{20,}"),
    re.compile(r"-----BEGIN (?:RSA |EC )?PRIVATE KEY-----"),
    re.compile(r"data:image/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]{200,}"),
]

SUBSCRIPTION_PLATFORMS = {"Vocus", "Substack"}


def _is_iso_datetime(val: Any) -> bool:
    if not isinstance(val, str) or not val.strip():
        return False
    try:
        datetime.fromisoformat(val.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


def validate_intelligence_record(record: dict[str, Any]) -> tuple[bool, list[str]]:
    errors: list[str] = []
    if not isinstance(record, dict):
        return False, ["Record must be a JSON object"]

    for field in INTEL_REQUIRED_FIELDS:
        if field not in record:
            errors.append(f"Missing required field: {field}")

    if record.get("schema_version") != "1.0.0":
        errors.append(f"Unsupported schema_version: {record.get('schema_version')!r} (expected '1.0.0')")

    iid = str(record.get("intelligence_id", ""))
    if not re.match(r"^intel_[a-z0-9_\-]{8,64}$", iid):
        errors.append(f"Invalid intelligence_id format: {iid!r}")

    if record.get("source_platform") not in VALID_PLATFORMS:
        errors.append(f"Invalid source_platform: {record.get('source_platform')!r}")
    if record.get("source_type") not in VALID_SOURCE_TYPES:
        errors.append(f"Invalid source_type: {record.get('source_type')!r}")
    if record.get("reporter_ai") not in VALID_REPORTERS:
        errors.append(f"Invalid reporter_ai: {record.get('reporter_ai')!r}")
    if record.get("market") not in VALID_MARKETS:
        errors.append(f"Invalid market: {record.get('market')!r}")
    if record.get("verification_status") not in VALID_VERIFICATION:
        errors.append(f"Invalid verification_status: {record.get('verification_status')!r}")
    if record.get("access_level") not in VALID_ACCESS:
        errors.append(f"Invalid access_level: {record.get('access_level')!r}")

    for dt_field in ("published_at", "collected_at", "first_seen_at"):
        if dt_field in record and not _is_iso_datetime(record.get(dt_field)):
            errors.append(f"Invalid ISO-8601 datetime in {dt_field}: {record.get(dt_field)!r}")

    conf = record.get("confidence")
    if not isinstance(conf, (int, float)) or not (0.0 <= float(conf) <= 1.0):
        errors.append(f"confidence must be a number in [0, 1], got {conf!r}")

    for list_field in (
        "sector", "sub_industry", "themes", "key_claims", "catalysts",
        "bullish_thesis", "bearish_thesis", "risks", "evidence",
        "related_symbols", "related_sources",
    ):
        if list_field in record and not isinstance(record[list_field], list):
            errors.append(f"{list_field} must be a list")

    if isinstance(record.get("evidence"), list):
        for idx, ev in enumerate(record["evidence"]):
            if not isinstance(ev, dict):
                errors.append(f"evidence[{idx}] must be an object")
                continue
            if ev.get("fact_type") not in VALID_FACT_TYPES:
                errors.append(f"evidence[{idx}].fact_type invalid: {ev.get('fact_type')!r}")
            if not str(ev.get("statement", "")).strip():
                errors.append(f"evidence[{idx}].statement cannot be empty")

    # Enforce subscription compliance: Vocus/Substack must be summary_only or private_only
    if record.get("source_platform") in SUBSCRIPTION_PLATFORMS and record.get("access_level") == "public":
        errors.append(
            f"Subscription source {record.get('source_platform')} should use access_level='summary_only' (or 'private_only'), not 'public'"
        )

    return len(errors) == 0, errors


def validate_ai_research_report(report: dict[str, Any]) -> tuple[bool, list[str]]:
    errors: list[str] = []
    if not isinstance(report, dict):
        return False, ["Report must be a JSON object"]

    req = [
        "schema_version", "report_id", "analyst_ai", "focus_domain",
        "market_data_date", "analyzed_at", "sources_used", "headline",
        "executive_summary", "market_views", "sector_insights", "stock_theses",
        "anomalies_or_divergences", "bullish_points", "bearish_points",
        "pending_verifications", "invalidation_conditions", "access_level",
    ]
    for f in req:
        if f not in report:
            errors.append(f"Missing required field: {f}")

    if report.get("schema_version") != "1.0.0":
        errors.append("schema_version must be '1.0.0'")
    if report.get("analyst_ai") not in {"GPT", "Gemini"}:
        errors.append(f"Invalid analyst_ai: {report.get('analyst_ai')!r}")
    if report.get("access_level") not in VALID_ACCESS:
        errors.append(f"Invalid access_level: {report.get('access_level')!r}")

    return len(errors) == 0, errors


def scan_payload_for_privacy_leaks(obj: Any, path: str = "$") -> list[str]:
    """Recursively scans an outbound public JSON payload for secrets, private fields, or paywall leaks."""
    violations: list[str] = []

    if isinstance(obj, dict):
        if obj.get("access_level") == "private_only":
            violations.append(f"{path}: private_only record must NEVER enter public site JSON")
        for k, v in obj.items():
            kl = str(k).lower()
            if kl in FORBIDDEN_PUBLIC_KEYS:
                violations.append(f"{path}.{k}: forbidden private/secret key")
            violations.extend(scan_payload_for_privacy_leaks(v, f"{path}.{k}"))

        # Paywall length guardrail for subscription summaries
        if obj.get("access_level") == "summary_only":
            summary = str(obj.get("summary", ""))
            if len(summary) > 1000:
                violations.append(
                    f"{path}.summary: summary_only exceeds 1000 chars ({len(summary)}) — keep concise synthesized bullet points, never paywalled full text"
                )
    elif isinstance(obj, list):
        for i, item in enumerate(obj):
            violations.extend(scan_payload_for_privacy_leaks(item, f"{path}[{i}]"))
    elif isinstance(obj, str):
        for pat in SECRET_PATTERNS:
            if pat.search(obj):
                violations.append(f"{path}: matched secret or embedded screenshot pattern ({pat.pattern[:28]}...)")
                break

    return violations


def sanitize_public_intelligence(record: dict[str, Any]) -> dict[str, Any] | None:
    """Drops private_only items and strips any forbidden keys before public export."""
    if record.get("access_level") == "private_only":
        return None
    cleaned = {k: v for k, v in record.items() if str(k).lower() not in FORBIDDEN_PUBLIC_KEYS}
    return cleaned
