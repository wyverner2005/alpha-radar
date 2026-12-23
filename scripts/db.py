#!/usr/bin/env python3
"""
Alpha Radar — SQLite Structured Storage & Immutable First-Discovery Registry.
Prevents look-ahead bias by freezing first_seen / first_discovery timestamps once recorded.
"""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS intelligence_items (
    intelligence_id TEXT PRIMARY KEY,
    event_cluster_id TEXT NOT NULL,
    schema_version TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    source_platform TEXT NOT NULL,
    source_account TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_url TEXT NOT NULL,
    published_at TEXT NOT NULL,
    collected_at TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    updated_at TEXT,
    reporter_ai TEXT NOT NULL,
    market TEXT NOT NULL,
    exchange TEXT,
    symbol TEXT,
    tradingview_symbol TEXT,
    company_name TEXT,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    confidence REAL NOT NULL,
    verification_status TEXT NOT NULL,
    access_level TEXT NOT NULL,
    is_demo INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_intel_symbol ON intelligence_items(symbol, market);
CREATE INDEX IF NOT EXISTS idx_intel_published ON intelligence_items(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_intel_cluster ON intelligence_items(event_cluster_id);

CREATE TABLE IF NOT EXISTS intelligence_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    intelligence_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    recorded_at TEXT NOT NULL,
    payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_research_reports (
    report_id TEXT PRIMARY KEY,
    analyst_ai TEXT NOT NULL,
    focus_domain TEXT NOT NULL,
    market_data_date TEXT NOT NULL,
    analyzed_at TEXT NOT NULL,
    access_level TEXT NOT NULL,
    is_demo INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_briefs (
    brief_date TEXT PRIMARY KEY,
    generated_at TEXT NOT NULL,
    headline TEXT NOT NULL,
    payload_json TEXT NOT NULL
);

-- IMMUTABLE First-Discovery Registry (append-only first timestamps; never overwritten retroactively)
CREATE TABLE IF NOT EXISTS first_discovery_records (
    record_key TEXT PRIMARY KEY,          -- e.g. TW:7765:2026-11
    market TEXT NOT NULL,
    symbol TEXT NOT NULL,
    company_name TEXT NOT NULL,
    theme TEXT,
    first_intel_at TEXT,
    first_intel_source TEXT,
    first_rs_strong_at TEXT,
    first_preferred_trend_at TEXT,
    first_sudden_vol_at TEXT,
    first_upgrade_at TEXT,
    breakdown_at TEXT,
    discovery_date TEXT NOT NULL,
    discovery_price REAL,
    ret_1d REAL,
    ret_3d REAL,
    ret_5d REAL,
    ret_10d REAL,
    ret_20d REAL,
    mfe_pct REAL,
    mae_pct REAL,
    rel_bench_20d REAL,
    outcome_status TEXT NOT NULL DEFAULT 'tracking',
    is_demo INTEGER NOT NULL DEFAULT 0,
    notes TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_health (
    source_id TEXT PRIMARY KEY,
    source_name TEXT NOT NULL,
    last_updated_at TEXT,
    status TEXT NOT NULL,
    items_count INTEGER NOT NULL DEFAULT 0,
    note TEXT
);

CREATE TABLE IF NOT EXISTS daily_briefs_v2 (
    brief_date TEXT PRIMARY KEY,
    generated_at TEXT NOT NULL,
    headline TEXT NOT NULL,
    payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS research_hypotheses (
    hypothesis_id TEXT PRIMARY KEY,
    first_proposed_date TEXT NOT NULL,
    status TEXT NOT NULL,
    last_updated_date TEXT NOT NULL,
    last_signature TEXT NOT NULL,
    payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hypothesis_updates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hypothesis_id TEXT NOT NULL,
    update_date TEXT NOT NULL,
    prev_status TEXT,
    new_status TEXT NOT NULL,
    change_summary TEXT NOT NULL,
    recorded_at TEXT NOT NULL
);
"""


def open_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA_SQL)
    conn.commit()
    return conn


def upsert_intelligence(conn: sqlite3.Connection, rec: dict[str, Any]) -> str:
    """
    Inserts or updates an intelligence record while strictly preserving the original `first_seen_at`
    and logging version history whenever content changes.
    """
    now_iso = datetime.now(timezone.utc).isoformat()
    iid = rec["intelligence_id"]
    row = conn.execute(
        "SELECT version, first_seen_at, payload_json FROM intelligence_items WHERE intelligence_id = ?",
        (iid,),
    ).fetchone()

    if row is None:
        version = int(rec.get("version", 1))
        first_seen = rec["first_seen_at"]
        action = "inserted"
    else:
        first_seen = min(row["first_seen_at"], rec["first_seen_at"])
        rec = dict(rec)
        rec["first_seen_at"] = first_seen
        old_payload = json.loads(row["payload_json"])
        if (
            old_payload.get("summary") == rec.get("summary")
            and old_payload.get("title") == rec.get("title")
            and old_payload.get("related_sources") == rec.get("related_sources")
            and old_payload.get("claim_status") == rec.get("claim_status")
            and old_payload.get("verification_status") == rec.get("verification_status")
        ):
            return "unchanged"
        version = int(row["version"]) + 1
        rec["version"] = version
        rec["updated_at"] = now_iso
        action = "updated"

    payload_str = json.dumps(rec, ensure_ascii=False, sort_keys=True)
    conn.execute(
        """
        INSERT INTO intelligence_items (
            intelligence_id, event_cluster_id, schema_version, version,
            source_platform, source_account, source_type, source_url,
            published_at, collected_at, first_seen_at, updated_at,
            reporter_ai, market, exchange, symbol, tradingview_symbol,
            company_name, title, summary, confidence, verification_status,
            access_level, is_demo, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(intelligence_id) DO UPDATE SET
            event_cluster_id=excluded.event_cluster_id,
            version=excluded.version,
            updated_at=excluded.updated_at,
            title=excluded.title,
            summary=excluded.summary,
            confidence=excluded.confidence,
            verification_status=excluded.verification_status,
            access_level=excluded.access_level,
            payload_json=excluded.payload_json
        """,
        (
            iid,
            rec.get("event_cluster_id") or iid,
            rec["schema_version"],
            version,
            rec["source_platform"],
            rec["source_account"],
            rec["source_type"],
            rec.get("source_url", ""),
            rec["published_at"],
            rec["collected_at"],
            first_seen,
            rec.get("updated_at"),
            rec["reporter_ai"],
            rec["market"],
            rec.get("exchange", ""),
            rec.get("symbol", ""),
            rec.get("tradingview_symbol", ""),
            rec.get("company_name", ""),
            rec["title"],
            rec["summary"],
            float(rec["confidence"]),
            rec["verification_status"],
            rec["access_level"],
            1 if rec.get("is_demo") else 0,
            payload_str,
        ),
    )
    conn.execute(
        "INSERT INTO intelligence_versions (intelligence_id, version, recorded_at, payload_json) VALUES (?, ?, ?, ?)",
        (iid, version, now_iso, payload_str),
    )
    return action


def upsert_ai_research(conn: sqlite3.Connection, report: dict[str, Any]) -> None:
    conn.execute(
        """
        INSERT INTO ai_research_reports (
            report_id, analyst_ai, focus_domain, market_data_date, analyzed_at,
            access_level, is_demo, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(report_id) DO UPDATE SET
            analyzed_at=excluded.analyzed_at,
            payload_json=excluded.payload_json
        """,
        (
            report["report_id"],
            report["analyst_ai"],
            report["focus_domain"],
            report["market_data_date"],
            report["analyzed_at"],
            report["access_level"],
            1 if report.get("is_demo") else 0,
            json.dumps(report, ensure_ascii=False),
        ),
    )


def upsert_daily_brief(conn: sqlite3.Connection, brief: dict[str, Any]) -> None:
    conn.execute(
        """
        INSERT INTO daily_briefs (brief_date, generated_at, headline, payload_json)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(brief_date) DO UPDATE SET
            generated_at=excluded.generated_at,
            headline=excluded.headline,
            payload_json=excluded.payload_json
        """,
        (
            brief["brief_date"],
            brief["generated_at"],
            brief["headline"],
            json.dumps(brief, ensure_ascii=False),
        ),
    )


def record_first_discovery(conn: sqlite3.Connection, rec: dict[str, Any]) -> None:
    """
    Immutable first-discovery insert/enrichment:
    - Original discovery_date, discovery_price, and earliest milestone timestamps are NEVER overwritten once set.
    - Forward performance metrics (1/3/5/10/20d, MFE, MAE, breakdown_at) update as new market bars arrive.
    """
    now_iso = datetime.now(timezone.utc).isoformat()
    key = rec["record_key"]
    existing = conn.execute(
        "SELECT * FROM first_discovery_records WHERE record_key = ?", (key,)
    ).fetchone()

    if existing is None:
        conn.execute(
            """
            INSERT INTO first_discovery_records (
                record_key, market, symbol, company_name, theme,
                first_intel_at, first_intel_source, first_rs_strong_at,
                first_preferred_trend_at, first_sudden_vol_at, first_upgrade_at,
                breakdown_at, discovery_date, discovery_price,
                ret_1d, ret_3d, ret_5d, ret_10d, ret_20d,
                mfe_pct, mae_pct, rel_bench_20d, outcome_status,
                is_demo, notes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                key,
                rec["market"],
                rec["symbol"],
                rec["company_name"],
                rec.get("theme"),
                rec.get("first_intel_at"),
                rec.get("first_intel_source"),
                rec.get("first_rs_strong_at"),
                rec.get("first_preferred_trend_at"),
                rec.get("first_sudden_vol_at"),
                rec.get("first_upgrade_at"),
                rec.get("breakdown_at"),
                rec["discovery_date"],
                rec.get("discovery_price"),
                rec.get("ret_1d"),
                rec.get("ret_3d"),
                rec.get("ret_5d"),
                rec.get("ret_10d"),
                rec.get("ret_20d"),
                rec.get("mfe_pct"),
                rec.get("mae_pct"),
                rec.get("rel_bench_20d"),
                rec.get("outcome_status", "tracking"),
                1 if rec.get("is_demo") else 0,
                rec.get("notes"),
                now_iso,
                now_iso,
            ),
        )
    else:
        # Preserve original first_* timestamps once recorded; only fill NULLs or update forward returns
        def keep_first(col: str) -> Any:
            return existing[col] if existing[col] is not None else rec.get(col)

        conn.execute(
            """
            UPDATE first_discovery_records SET
                first_intel_at=?,
                first_intel_source=?,
                first_rs_strong_at=?,
                first_preferred_trend_at=?,
                first_sudden_vol_at=?,
                first_upgrade_at=?,
                breakdown_at=?,
                ret_1d=?, ret_3d=?, ret_5d=?, ret_10d=?, ret_20d=?,
                mfe_pct=?, mae_pct=?, rel_bench_20d=?,
                outcome_status=?, notes=?, updated_at=?
            WHERE record_key=?
            """,
            (
                keep_first("first_intel_at"),
                keep_first("first_intel_source"),
                keep_first("first_rs_strong_at"),
                keep_first("first_preferred_trend_at"),
                keep_first("first_sudden_vol_at"),
                keep_first("first_upgrade_at"),
                keep_first("breakdown_at"),
                rec.get("ret_1d", existing["ret_1d"]),
                rec.get("ret_3d", existing["ret_3d"]),
                rec.get("ret_5d", existing["ret_5d"]),
                rec.get("ret_10d", existing["ret_10d"]),
                rec.get("ret_20d", existing["ret_20d"]),
                rec.get("mfe_pct", existing["mfe_pct"]),
                rec.get("mae_pct", existing["mae_pct"]),
                rec.get("rel_bench_20d", existing["rel_bench_20d"]),
                rec.get("outcome_status", existing["outcome_status"]),
                rec.get("notes", existing["notes"]),
                now_iso,
                key,
            ),
        )


def load_all_intelligence(conn: sqlite3.Connection, include_private: bool = False) -> list[dict[str, Any]]:
    sql = "SELECT payload_json FROM intelligence_items"
    if not include_private:
        sql += " WHERE access_level != 'private_only'"
    sql += " ORDER BY published_at DESC"
    return [json.loads(r["payload_json"]) for r in conn.execute(sql).fetchall()]


def load_all_research(conn: sqlite3.Connection, include_private: bool = False) -> list[dict[str, Any]]:
    sql = "SELECT payload_json FROM ai_research_reports"
    if not include_private:
        sql += " WHERE access_level != 'private_only'"
    sql += " ORDER BY market_data_date DESC, analyzed_at DESC"
    return [json.loads(r["payload_json"]) for r in conn.execute(sql).fetchall()]


def load_all_discoveries(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM first_discovery_records ORDER BY discovery_date DESC, symbol ASC"
    ).fetchall()
    return [dict(r) for r in rows]


def load_all_brief_dates(conn: sqlite3.Connection) -> list[str]:
    rows = conn.execute("SELECT brief_date FROM daily_briefs ORDER BY brief_date DESC").fetchall()
    return [r["brief_date"] for r in rows]


def upsert_daily_brief_v2(conn: sqlite3.Connection, brief: dict[str, Any]) -> None:
    """Saves immutable-by-date V2 evening brief snapshot."""
    conn.execute(
        """
        INSERT INTO daily_briefs_v2 (brief_date, generated_at, headline, payload_json)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(brief_date) DO UPDATE SET
            generated_at=excluded.generated_at,
            headline=excluded.headline,
            payload_json=excluded.payload_json
        """,
        (
            brief["brief_date"],
            brief["generated_at"],
            brief.get("editorial_headline", {}).get("title", ""),
            json.dumps(brief, ensure_ascii=False),
        ),
    )


def load_all_brief_v2_dates(conn: sqlite3.Connection) -> list[str]:
    rows = conn.execute("SELECT brief_date FROM daily_briefs_v2 ORDER BY brief_date DESC").fetchall()
    return [r["brief_date"] for r in rows]


def load_previous_brief_v2(conn: sqlite3.Connection, current_date: str) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT payload_json FROM daily_briefs_v2 WHERE brief_date < ? ORDER BY brief_date DESC LIMIT 1",
        (current_date,),
    ).fetchone()
    return json.loads(row["payload_json"]) if row else None


def upsert_research_hypothesis(
    conn: sqlite3.Connection,
    hyp: dict[str, Any],
    eval_date: str,
    signature: str,
    change_summary: str,
) -> tuple[bool, list[dict[str, Any]]]:
    """
    Persists a cross-date research hypothesis and records append-only status/checklist changes.
    Returns (changed_today, status_history).
    """
    now_iso = datetime.now(timezone.utc).isoformat()
    hid = hyp["hypothesis_id"]
    row = conn.execute(
        "SELECT status, last_updated_date, last_signature FROM research_hypotheses WHERE hypothesis_id = ?",
        (hid,),
    ).fetchone()

    changed = False
    if row is None:
        changed = True
        conn.execute(
            """
            INSERT INTO research_hypotheses (
                hypothesis_id, first_proposed_date, status, last_updated_date, last_signature, payload_json
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (hid, hyp["first_proposed_date"], hyp["status"], eval_date, signature, json.dumps(hyp, ensure_ascii=False)),
        )
        conn.execute(
            """
            INSERT INTO hypothesis_updates (hypothesis_id, update_date, prev_status, new_status, change_summary, recorded_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (hid, eval_date, None, hyp["status"], change_summary or "首次建立研究假設追蹤", now_iso),
        )
    else:
        prev_sig = row["last_signature"]
        prev_status = row["status"]
        if prev_sig != signature:
            changed = True
            conn.execute(
                """
                UPDATE research_hypotheses
                SET status=?, last_updated_date=?, last_signature=?, payload_json=?
                WHERE hypothesis_id=?
                """,
                (hyp["status"], eval_date, signature, json.dumps(hyp, ensure_ascii=False), hid),
            )
            conn.execute(
                """
                INSERT INTO hypothesis_updates (hypothesis_id, update_date, prev_status, new_status, change_summary, recorded_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (hid, eval_date, prev_status, hyp["status"], change_summary or "追蹤條件出現實質變化", now_iso),
            )
        else:
            # Keep last_updated_date unchanged if nothing materially changed;
            # stay visible on the same day it changed, then collapse automatically on subsequent days.
            changed = (row["last_updated_date"] == eval_date)

    hist_rows = conn.execute(
        """
        SELECT update_date, prev_status, new_status, change_summary
        FROM hypothesis_updates
        WHERE hypothesis_id = ?
        ORDER BY id DESC LIMIT 10
        """,
        (hid,),
    ).fetchall()
    return changed, [dict(r) for r in hist_rows]

