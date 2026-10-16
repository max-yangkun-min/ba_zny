import copy
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import gap_up_data as g
from analysis_jobs import AnalysisJobs
from tdx_provider import TDXProvider
from user_security import Quota


class RecommendationPerfTests(unittest.TestCase):
    def test_overnight_risk_does_not_fetch_unrelated_markets(self):
        with ExitStack() as stack:
            for name in ("fetch_em_fast_news", "fetch_overnight_news", "fetch_sina_roll_news", "fetch_announcements"):
                stack.enter_context(patch.object(g, name, return_value=[]))
            for name in ("fetch_us_indexes", "fetch_us_watch", "fetch_hk_close", "fetch_market_temp", "fetch_sector_flow", "fetch_gainers"):
                stack.enter_context(patch.object(g, name, side_effect=AssertionError("unrelated market request")))
            result = g.fetch_premarket_intel(True, news_only=True)
            self.assertIn("major_events", result)
            self.assertIn("announcements", result)
            self.assertNotIn("a_prev_close", result)

    def provider(self, directory, runner):
        provider = TDXProvider(Path(directory) / "tdx.json", runner=runner)
        provider._config = {"token": "test-only"}
        return provider

    def test_supplier_failure_stops_all_remaining_batches_and_recovers(self):
        codes = [str(600000 + i) for i in range(400)]
        with tempfile.TemporaryDirectory() as directory:
            runner = Mock(side_effect=TimeoutError("supplier failed"))
            provider = self.provider(directory, runner)
            with patch("tdx_provider.time.monotonic", return_value=100):
                self.assertTrue(all(not bars for bars in provider.daily_batch(codes, True).values()))
                provider.daily_batch(["000001"], True)
                self.assertEqual(runner.call_count, 1)
            runner.side_effect = None
            runner.return_value = {"000001": [{"close": 10}]}
            with patch("tdx_provider.time.monotonic", return_value=161):
                self.assertEqual(provider.daily_batch(["000001"], True)["000001"], [{"close": 10}])
            self.assertEqual(runner.call_count, 2)

    def test_failure_preserves_previous_batch_and_deduplicates_codes(self):
        codes = [str(600000 + i) for i in range(45)]
        first = {c: [{"close": 10}] for c in codes[:20]}
        with tempfile.TemporaryDirectory() as directory:
            runner = Mock(side_effect=[first, TimeoutError("failed")])
            provider = self.provider(directory, runner)
            result = provider.daily_batch(codes + codes, True)
            self.assertEqual(len(result), 45)
            self.assertTrue(all(result[c] for c in codes[:20]))
            self.assertTrue(all(not result[c] for c in codes[20:]))
            self.assertEqual(runner.call_count, 2)

    def test_all_missing_history_fails_real_analysis_and_refunds_quota(self):
        members = [{
            "code": str(600000 + i), "name": "测试科技",
            "time": "20261013143000", "pct": 1, "last": 10,
            "amount": 100000, "industry": "半导体",
            "selected_sectors": ["半导体"],
        } for i in range(40)]
        stubs = {
            "fetch_ths_industries": {"nodes": [{"code": "881121", "name": "半导体"}]},
            "fetch_em_fast_news": [], "fetch_overnight_news": [],
            "fetch_sina_roll_news": [], "fetch_market_temp": {"analysis_date": "2026-10-13"},
            "fetch_kline_raw": [], "fetch_sector_flow": [],
            "fetch_sector_members_by_names": {"sectors": [{"name": "半导体"}], "members": members},
            "_tdx_funds": None, "_batch_daily": {},
        }
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            for name, value in stubs.items():
                stack.enter_context(patch.object(g, name, return_value=copy.deepcopy(value)))
            tail = stack.enter_context(patch.object(g, "fetch_tail", side_effect=AssertionError("must fail before optional data")))
            quota = Quota(str(Path(directory) / "quota.sqlite"))
            user = {"id": "one", "daily_limit": 1}
            jobs = AnalysisJobs()
            try:
                job = jobs.submit("one", lambda: g.analyze_pool(["半导体"], True), quota, quota.reserve(user))
                result = jobs.jobs[job]["future"].result(timeout=3)
                self.assertTrue(result["data_insufficient"])
                self.assertEqual(result["analyzed"], 0)
                self.assertEqual(result["kline_missing"], 40)
                self.assertEqual(quota.status(user)["remaining"], 1)
                tail.assert_not_called()
            finally:
                jobs.executor.shutdown()

    def test_successful_analysis_fetches_sector_flow_once(self):
        members = [{
            "code": str(600000 + i), "name": "测试科技", "time": "20261013143000",
            "pct": 1, "last": 10, "amount": 100000, "turnover": 2, "vol_ratio": 1,
            "industry": "半导体", "selected_sectors": ["半导体"],
        } for i in range(40)]
        bars = [{"date": "2026-10-13", "open": 10, "close": 10, "high": 11,
                 "low": 9, "volume": 1000} for _ in range(60)]
        stubs = {
            "fetch_ths_industries": {"nodes": [{"code": "881121", "name": "半导体"}]},
            "fetch_em_fast_news": [], "fetch_overnight_news": [], "fetch_sina_roll_news": [],
            "fetch_market_temp": {"analysis_date": "2026-10-13"}, "fetch_kline_raw": [],
            "fetch_sector_flow": [], "_tdx_funds": None,
            "fetch_sector_members_by_names": {"sectors": [{"name": "半导体"}], "members": members},
            "_batch_daily": {m["code"]: bars for m in members}, "fetch_tail": {},
            "_fetch_stock_fund_em": None, "fetch_northbound_flow": {},
            "fetch_commodities": {}, "fetch_dragon_tiger": [], "fetch_concept_flow": [],
            "fetch_domestic_liquidity": {},
        }
        with ExitStack() as stack:
            mocks = {name: stack.enter_context(patch.object(g, name, return_value=value))
                     for name, value in stubs.items()}
            result = g.analyze_pool(["半导体"], True)
            self.assertEqual(result["analyzed"], 40)
            self.assertFalse(result.get("data_insufficient"))
            self.assertIsInstance(result["decision_picks"], list)
            mocks["fetch_sector_flow"].assert_called_once_with(force=True)
