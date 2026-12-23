#!/usr/bin/env python3
"""
Alpha Radar V1.0 — Automated Verification Suite
Tests:
1. Formal JSON Schema v1.0.0 validation (including Vocus/Substack summary_only enforcement)
2. Pre-publish Privacy & Paywall Leak Gate (blocks private_only, secrets, paywall full text)
3. Cross-source deduplication (10 reposts -> 1 canonical cluster preserving earliest first_seen_at)
4. RS Scanner exact sudden volume definition (vol / prev_vol, NOT 20-bar average)
5. Immutable SQLite first_discovery_records & version audit trail
6. Real 7765 中華資安 Trend Quality Score & walk-forward backtest validation
"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import db as db_mod
from dedup import deduplicate_intelligence
from schema_validator import (
    scan_payload_for_privacy_leaks,
    validate_intelligence_record,
)
from trend_scorer import backtest_first_discovery, compute_sudden_volume, evaluate_trend_quality


def _sample_intel(**overrides) -> dict:
    base = {
        "schema_version": "1.0.0",
        "intelligence_id": "intel_20261222_test_0001",
        "source_platform": "X",
        "source_account": "@tester_a",
        "source_type": "social_post",
        "source_url": "https://x.com/tester_a/status/123456?utm_source=share",
        "published_at": "2026-12-20T08:00:00+08:00",
        "collected_at": "2026-12-20T08:10:00+08:00",
        "first_seen_at": "2026-12-20T08:10:00+08:00",
        "reporter_ai": "Grok",
        "market": "TW",
        "exchange": "TWSE",
        "symbol": "7765",
        "tradingview_symbol": "TWSE:7765",
        "company_name": "中華資安",
        "sector": ["數位雲端"],
        "sub_industry": ["資安託管服務"],
        "themes": ["資安"],
        "title": "中華資安企業資安需求擴張",
        "summary": "企業零信任與 SOC 託管需求成長，觀察均線多頭結構。",
        "key_claims": ["零信任預算成長"],
        "catalysts": ["合規升級"],
        "bullish_thesis": ["訂閱續約率高"],
        "bearish_thesis": ["短線乖離偏大"],
        "risks": ["標案認列遞延"],
        "evidence": [{"fact_type": "raw_fact", "statement": "測試客觀證據", "metric_value": None, "as_of": "2026-12-20", "source_ref": "test"}],
        "confidence": 0.8,
        "verification_status": "unverified",
        "related_symbols": [],
        "related_sources": [],
        "access_level": "public",
    }
    base.update(overrides)
    return base


class TestAlphaRadarPipeline(unittest.TestCase):
    def test_schema_validation_and_subscription_guard(self):
        ok, errs = validate_intelligence_record(_sample_intel())
        self.assertTrue(ok, errs)

        # Vocus with public access_level MUST fail (requires summary_only or private_only)
        bad = _sample_intel(source_platform="Vocus", access_level="public")
        ok2, errs2 = validate_intelligence_record(bad)
        self.assertFalse(ok2)
        self.assertTrue(any("summary_only" in e for e in errs2))

    def test_privacy_and_paywall_leak_gate(self):
        # Private record blocked
        leaks1 = scan_payload_for_privacy_leaks({"items": [_sample_intel(access_level="private_only")]})
        self.assertTrue(len(leaks1) >= 1)

        # Secret token blocked
        leaks2 = scan_payload_for_privacy_leaks({"note": "leaked ghp_1234567890abcdefghijklmno token"})
        self.assertTrue(len(leaks2) >= 1)

        # Forbidden key blocked
        leaks3 = scan_payload_for_privacy_leaks({"raw_full_text": "secret paid article"})
        self.assertTrue(len(leaks3) >= 1)

        # Clean public summary_only passes
        clean = _sample_intel(source_platform="Vocus", access_level="summary_only")
        self.assertEqual(scan_payload_for_privacy_leaks(clean), [])

    def test_dedup_ten_reposts_collapse_to_one_event(self):
        reposts = []
        for idx in range(10):
            reposts.append(_sample_intel(
                intelligence_id=f"intel_20261220_repost_{idx:02d}",
                source_account=f"@account_{idx}",
                source_url=f"https://x.com/account_{idx}/status/{9000 + idx}",
                published_at=f"2026-12-20T0{idx}:00:00+08:00" if idx < 10 else "2026-12-20T10:00:00+08:00",
                first_seen_at=f"2026-12-20T0{idx}:05:00+08:00",
                title="中華資安企業資安需求擴張與 SOC 監控成長觀察",
                summary="企業零信任與 SOC 託管需求成長，觀察均線多頭結構與成交額變化。",
            ))
        merged = deduplicate_intelligence(reposts)
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["first_seen_at"], "2026-12-20T00:05:00+08:00")
        self.assertEqual(len(merged[0]["related_sources"]), 9)

    def test_sudden_volume_strictly_uses_prev_bar(self):
        # Bar 1 = 100, Bar 2 = 260 (2.6x -> level 1), Bar 3 = 1350 (5.19x -> level 2)
        candles = [
            ["2026-12-01", 10, 11, 9, 10.5, 100.0],
            ["2026-12-02", 10.5, 12, 10, 11.8, 260.0],
            ["2026-12-03", 11.8, 13, 11.5, 12.9, 1350.0],
            ["2026-12-04", 12.9, 13.2, 12.5, 13.0, 1350.0],
        ]
        flags = compute_sudden_volume(candles, 2.5, 5.0)
        self.assertEqual(flags[0]["level"], 0)
        self.assertEqual(flags[1]["level"], 1)
        self.assertAlmostEqual(flags[1]["ratio"], 2.6, places=2)
        self.assertEqual(flags[2]["level"], 2)
        self.assertEqual(flags[3]["level"], 0)

    def test_sqlite_first_discovery_immutability(self):
        with tempfile.TemporaryDirectory() as td:
            conn = db_mod.open_db(Path(td) / "test.sqlite")
            db_mod.record_first_discovery(conn, {
                "record_key": "TW:7765:2026-11",
                "market": "TW",
                "symbol": "7765",
                "company_name": "中華資安",
                "theme": "資安",
                "first_intel_at": "2026-11-10",
                "first_preferred_trend_at": "2026-11-12",
                "discovery_date": "2026-11-12",
                "discovery_price": 300.0,
                "ret_5d": 8.5,
            })
            # Attempt overwrite with later timestamps -> must keep original earliest dates!
            db_mod.record_first_discovery(conn, {
                "record_key": "TW:7765:2026-11",
                "market": "TW",
                "symbol": "7765",
                "company_name": "中華資安",
                "theme": "資安",
                "first_intel_at": "2026-12-20",
                "first_preferred_trend_at": "2026-12-20",
                "discovery_date": "2026-12-20",
                "discovery_price": 600.0,
                "ret_5d": 8.5,
                "ret_20d": 102.0,
            })
            conn.commit()
            rows = db_mod.load_all_discoveries(conn)
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["discovery_date"], "2026-11-12")
            self.assertEqual(rows[0]["first_intel_at"], "2026-11-10")
            self.assertEqual(rows[0]["first_preferred_trend_at"], "2026-11-12")
            self.assertEqual(rows[0]["ret_20d"], 102.0)
            conn.close()

    def test_real_7765_data_and_site_outputs(self):
        cfg = json.loads((ROOT / "config" / "trend_score_config.json").read_text(encoding="utf-8"))
        tw_cache = ROOT / "site" / "data" / "charts" / "tw_candidates.json"
        if not tw_cache.exists():
            self.skipTest("Run update_alpha_radar.py first")
        charts = json.loads(tw_cache.read_text(encoding="utf-8"))
        self.assertIn("7765", charts)
        c7765 = charts["7765"]
        self.assertGreater(len(c7765["d1"]), 100)
        self.assertGreater(len(c7765.get("h1", [])), 50)

        tq = evaluate_trend_quality(c7765["d1"], c7765.get("h1"), cfg)
        self.assertTrue(tq["eligible"])
        self.assertGreaterEqual(tq["score"], 60.0)
        self.assertGreater(tq["metrics"]["sma30"], tq["metrics"]["sma45"])
        self.assertGreater(tq["metrics"]["sma45"], tq["metrics"]["sma60"])

        bt = backtest_first_discovery(c7765["d1"], cfg)
        self.assertIsNotNone(bt)
        self.assertIsNotNone(bt["discovery_date"])

        # Ensure all generated public JSON files pass privacy gate
        for fname in ("manifest.json", "brief_latest.json", "opportunities.json", "narratives.json", "research.json", "sources.json", "history.json"):
            p = ROOT / "site" / "data" / fname
            self.assertTrue(p.exists(), f"Missing {fname}")
            leaks = scan_payload_for_privacy_leaks(json.loads(p.read_text(encoding="utf-8")), fname)
            self.assertEqual(leaks, [], f"Privacy leak in {fname}: {leaks}")

    def test_youtube_sync_parsing_and_matching(self):
        from youtube_sync import clean_description, extract_timestamps_from_text, match_entities_and_themes
        taxonomy = json.loads((ROOT / "config" / "taxonomy.json").read_text(encoding="utf-8"))
        desc = (
            "錄製時間 : 2026/12/19 16:00\n"
            "- 美光財報\n"
            "- DDR4 現貨轉跌、合約價仍在高檔，台股記憶體要觀察什麼？\n"
            "- NVIDIA 為何強彈？\n"
            "05:10 美光與 DDR4 記憶體重點\n"
            "---------------\n"
            "免費用戶可直接試用 APP 專業版\n"
        )
        cleaned, bullets = clean_description(desc, ["---------------", "免費用戶可直接試用"])
        self.assertNotIn("APP 專業版", cleaned)
        self.assertEqual(len(bullets), 3)

        ts = extract_timestamps_from_text(desc, "https://www.youtube.com/watch?v=ZgjsX1tGZ_A")
        self.assertEqual(len(ts), 1)
        self.assertEqual(ts[0]["seconds"], 310)
        self.assertIn("t=310s", ts[0]["jump_url"])

        syms, themes = match_entities_and_themes("力旺怎麼了？\n" + cleaned, taxonomy)
        sym_codes = {s["symbol"] for s in syms}
        self.assertIn("3529", sym_codes)
        self.assertIn("MU", sym_codes)
        self.assertIn("NVDA", sym_codes)
        self.assertIn("記憶體", themes)
        self.assertIn("AI伺服器", themes)

    def test_grok_normalizer_separates_format_and_veracity(self):
        from normalizer import normalize_intelligence_record
        grok_path = ROOT / "inbox" / "incoming" / "2026-12-23_grok_x.json"
        if not grok_path.exists():
            self.skipTest("2026-12-23_grok_x.json not present")
        items = json.loads(grok_path.read_text(encoding="utf-8"))
        normalized = [normalize_intelligence_record(x) for x in items]
        # First item cites DWF Labs & RedStone quant_metric -> must NOT be data_missing, and must NOT fabricate bullish_thesis!
        first = normalized[0]
        self.assertEqual(first["claim_status"], "partially_verified")
        self.assertEqual(first["verification_status"], "partially_verified")
        self.assertEqual(first["bullish_thesis"], [])
        self.assertIn("bullish_thesis", first["missing_optional_fields"])
        self.assertIn(first["schema_completeness"], ("partial_normalized", "minimal"))
        # Unverified assertion list (@DegenRadar4) -> social_rumor
        last = next(x for x in normalized if x["source_account"] == "@DegenRadar4")
        self.assertEqual(last["claim_status"], "social_rumor")

    def test_v2_evening_brief_and_tracker_outputs(self):
        v2_path = ROOT / "site" / "data" / "brief_v2_latest.json"
        if not v2_path.exists():
            self.skipTest("Run update_alpha_radar.py first")
        b = json.loads(v2_path.read_text(encoding="utf-8"))
        self.assertEqual(b["schema_version"], "2.0.0")
        for key in (
            "editorial_headline", "market_stories", "featured_insights", "social_highlights",
            "rotation_alerts", "consensus_divergence", "chart_candidates", "research_tracker",
            "changes_since_yesterday", "source_freshness",
        ):
            self.assertIn(key, b)
        self.assertLessEqual(len(b["editorial_headline"]["key_numbers"]), 3)
        self.assertTrue(2 <= len(b["market_stories"]) <= 4)
        self.assertTrue(1 <= len(b["featured_insights"]) <= 2)
        self.assertTrue(len(b["chart_candidates"]) >= 3)
        # Strict privacy gate on V2 output
        self.assertEqual(scan_payload_for_privacy_leaks(b, "brief_v2_latest.json"), [])


if __name__ == "__main__":
    unittest.main()
