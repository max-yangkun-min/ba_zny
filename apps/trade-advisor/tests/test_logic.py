import sys
import unittest
import time
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import gap_up_data as g
from datasource import DataSourceRouter, Provider


class ReviewTests(unittest.TestCase):
    def setUp(self):
        g._WINDOW_CACHE.clear()

    def window(self, high=101, end=99, missing=False):
        with (
            patch.object(g, "_trading_days", return_value=["2026-09-30", "2026-10-09"]),
            patch.object(g, "_rec_day_close", return_value=100),
            patch.object(
                g,
                "_window_from_tdx",
                return_value={
                    "prices": [100, end],
                    "highs": [100, high],
                    "end_price": None if missing else end,
                },
            ),
        ):
            return g.fetch_window_for_recommendation("600519", "2026-09-30", True)

    def test_boundaries_and_holiday(self):
        r = self.window()
        self.assertTrue(r["hit"])
        self.assertEqual(r["next_trading_day"], "2026-10-09")
        self.assertFalse(self.window(high=100.995)["hit"])
        self.assertFalse(self.window(end=98.999)["hit"])

    def test_missing_0950(self):
        r = self.window(missing=True)
        self.assertTrue(r["data_insufficient"])
        self.assertNotIn("hit", r)

    def test_empty_calendar(self):
        with patch.object(g, "_trading_days", return_value=[]):
            self.assertTrue(
                g.fetch_window_for_recommendation("600519", "2026-09-30", True)[
                    "data_insufficient"
                ]
            )

    def test_minute_high_and_close(self):
        bars = [
            {"day": "2026-10-09 09:31:00", "open": 100, "high": 102, "close": 101},
            {"day": "2026-10-09 09:50:00", "open": 100, "high": 100, "close": 99},
        ]
        with patch.object(g, "fetch_market_minute", return_value=bars):
            r = g._window_from_tdx("600519", "2026-10-09", "0930", "0950")
            self.assertEqual(max(r["highs"]), 102)
            self.assertEqual(r["end_price"], 99)

    def test_score_missing(self):
        dims = g.compute_six_dim({}, {}, g.load_rules_config(), None)
        self.assertTrue(all(d["score"] is None for d in dims.values()))

    def test_market_weights_and_missing(self):
        market = {
            "indexes": [
                {"last": 12, "ma5": 10, "above_ma20": True, "bull_align": True}
            ],
            "limit_up_count": 80,
            "max_boards": 5,
            "break_rate": 0.1,
            "profit_effect": 4,
        }
        r = g.compute_market_env_score(market, 1.2, True, {})
        self.assertEqual(r["score"], 100)
        self.assertEqual(
            r["components"],
            {"trend": 40, "sentiment": 30, "volume": 20, "profit_effect": 10},
        )
        del market["profit_effect"]
        r = g.compute_market_env_score(market, 1.2, True, {})
        self.assertEqual(r["score"], 100)
        self.assertTrue(r["partial"])
        self.assertEqual(r["valid_components"], 3)

    def test_sector_weights_and_missing(self):
        r = g.compute_sector_rotation_score(
            ["保险"],
            [{"name": "保险", "main_inflow": 2e8}],
            {"保险": {"core_avg_pct": 3}},
            -5,
            {},
            {},
            news=[{"title": "保险行业新订单利好"}],
        )
        self.assertEqual(r["score"], 100)
        r = g.compute_sector_rotation_score(
            ["保险"], [], {"保险": {"core_avg_pct": 3}}, -5, {}, {}, news=[]
        )
        self.assertAlmostEqual(r["score"], round(45 / 65 * 100, 2))
        self.assertTrue(r["partial"])

    def test_incomplete_sector_pages(self):
        with (
            patch("tdx_provider.TDX.fetch", return_value={}),
            patch.object(g, "_industry_cache_load", return_value=None),
            patch.object(g, "_industry_cache_save"),
            patch.object(
                g,
                "fetch_ths_industries",
                return_value={"nodes": [{"name": "半导体", "code": "881121"}]},
            ),
            patch.object(
                g, "http_get", return_value='<span class="page_info">1/10</span>'
            ),
            patch.object(g, "_sina_sector_map", return_value={}),
        ):
            r = g.fetch_sector_members_by_names(["半导体"])
            self.assertTrue(r["data_insufficient"])
            self.assertEqual(r["members"], [])

    def test_fallback_age(self):
        c = g.LastGoodCache()
        c["q"] = {"last": 10, "time": "source"}
        self.assertTrue(c.get("q")["stale"])
        c.timestamps["q"] = time.time() - 61
        self.assertIsNone(c.get("q"))

    def test_scope_no_alias(self):
        with (
            patch.object(
                g,
                "fetch_ths_industries",
                return_value={"nodes": [{"name": "半导体", "code": "1"}]},
            ),
            patch.object(
                g,
                "_fetch_members_via_sina",
                side_effect=AssertionError("不允许宽行业回退"),
            ),
        ):
            self.assertTrue(
                g.fetch_sector_members_by_names(["人工智能"])["data_insufficient"]
            )

    def test_retry_incomplete(self):
        class Fake(Provider):
            capabilities = {"quote"}

            def __init__(self, name, value):
                self.name = name
                self.value = value

            def available(self):
                return True

            def fetch(self, key, params):
                return self.value

        # 用最近源时间，仅测路由完整性，非线上数据。
        from datetime import datetime, timezone, timedelta

        stamp = (
            datetime.now(timezone(timedelta(hours=8))) - timedelta(seconds=2)
        ).strftime("%Y%m%d%H%M%S")
        good = {"last": 10, "high": 11, "prev_close": 9, "time": stamp}
        for bad in (
            None,
            {},
            {"error": "error"},
            {"last": 10},
            {"data_insufficient": True},
        ):
            r = DataSourceRouter([Fake("primary", bad), Fake("backup", good)])
            self.assertEqual(r.get("quote"), good)


if __name__ == "__main__":
    unittest.main()


class WeeklyTests(unittest.TestCase):
    def test_weekly_candidates_use_weekly_market_and_fund_evidence(self):
        import json
        from contextlib import ExitStack

        captured = []
        market = {
            "pool_source": "test-source",
            "pool_source_time": "test-time",
            "analysis_date": "2026-10-13",
        }

        def score(candidate, *_args):
            captured.append(candidate.copy())
            return 70, {}

        stubs = {
            "load_rules_config": {},
            "http_get": json.dumps(
                {"data": {"pool": [{"c": "600519", "n": "测试", "hybk": "测试行业"}]}}
            ),
            "fetch_gainers": [
                {"code": "600519", "fund_evidence": {"source": "test-funds"}}
            ],
            "fetch_sector_flow": [],
            "fetch_news": [],
            "fetch_news_search": {},
            "_batch_daily": {},
            "fetch_kline_analysis": {"chg_5d": 1},
            "fetch_tail": {},
            "fetch_market_temp": market,
            "fetch_kline_raw": [],
            "compute_six_dim": {},
        }
        with ExitStack() as stack:
            for name, value in stubs.items():
                stack.enter_context(patch.object(g, name, return_value=value))
            stack.enter_context(
                patch.object(g, "compute_base_gap_prob", side_effect=score)
            )
            result = g.fetch_week_analyze(days=1)
        self.assertEqual(result["candidate_count"], 1)
        self.assertEqual(captured[0]["_limit_source"], "test-source")
        self.assertEqual(captured[0]["analysis_date"], "2026-10-13")
        self.assertEqual(captured[0]["fund_evidence"], {"source": "test-funds"})
