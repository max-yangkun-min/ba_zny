import datetime as dt
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from tdx_market import market_code, parse_bars, parse_quotes, execute, TZ
from tdx_provider import TDXProvider
import gap_up_data as g


class MarketTests(unittest.TestCase):
    def bars(self):
        return {
            "Date": [20261008, 20261008],
            "Time": [93100, 95000],
            "Open": [100, 100],
            "High": [102, 101],
            "Low": [99, 99],
            "Close": [101, 100],
            "Volume": [100, 200],
            "Amount": [1.01, 2],
        }

    def provider(self, runner):
        provider = TDXProvider(config="/nonexistent/tdx.json", runner=runner)
        provider._config = {"token": "fixture"}
        self.addCleanup(provider.worker.shutdown)
        return provider

    def test_overlapping_daily_batches_reuse_symbols_and_original_time(self):
        calls = []
        def run(key, params):
            calls.append((key, dict(params)))
            return [{"date": "2026-10-20", "close": 10}]
        provider = self.provider(run)
        base = {"days": 60, "adjust": "none"}
        with patch("tdx_provider.time.time", return_value=1000):
            first = provider.fetch("daily_batch", {**base, "codes": ["600000", "600001"]})
        with patch("tdx_provider.time.time", return_value=1010):
            second = provider.fetch("daily_batch", {**base, "codes": ["600001.SH", "600002.SH"]})
            self.assertEqual(len(calls), 3)
            self.assertEqual(first["600001"], second["600001"])
            self.assertEqual(provider.cache[provider._market_key("daily_batch", {**base, "codes": ["600001.SH", "600002.SH"]})][1], 1000)
            provider.fetch("daily", {**base, "code": "600001.SH"})
            self.assertEqual(len(calls), 3)
            provider.fetch("daily_batch", {**base, "adjust": "front", "codes": ["600001"]})
            provider.fetch("daily_batch", {**base, "start": "2026-10-01", "codes": ["600001"]})
            provider.fetch("daily_batch", {**base, "force": True, "codes": ["600001"]})
            self.assertEqual(len(calls), 6)

    def test_daily_partial_failure_backoff_and_recovery(self):
        run = Mock(side_effect=[[{"close": 10}], ValueError("unavailable"), [{"close": 11}]])
        provider = self.provider(run)
        params = {"codes": ["600000", "600001"], "days": 60}
        with patch("tdx_provider.time.time", return_value=1000):
            first = provider.fetch("daily_batch", params)
            second = provider.fetch("daily_batch", {**params, "force": True})
        # Force never bypasses the failed symbol's cooldown. The successful symbol is refreshed.
        self.assertEqual(first["600000"], [{"close": 10}])
        self.assertEqual(first["600001"], [])
        self.assertEqual(second["600001"], [])
        self.assertEqual(run.call_count, 3)
        run.side_effect = None
        run.return_value = [{"close": 12}]
        with patch("tdx_provider.time.time", return_value=1061):
            recovered = provider.fetch("daily_batch", params)
        self.assertEqual(recovered["600001"], [{"close": 12}])
        self.assertEqual(run.call_count, 4)

    def test_daily_batch_budget_retains_completed_symbols_without_more_calls(self):
        now = [0]
        def run(key, params):
            now[0] += 21
            return [{"close": 10}]
        runner = Mock(side_effect=run)
        provider = self.provider(runner)
        with patch("tdx_provider.time.monotonic", side_effect=lambda: now[0]):
            values = provider.fetch("daily_batch", {"codes": ["600000", "600001"]})
        self.assertEqual(runner.call_count, 1)
        self.assertEqual(values["600000"], [{"close": 10}])
        self.assertEqual(values["600001"], [])
        self.assertIsNone(provider._deadline)

    def test_daily_worker_timeout_uses_remaining_budget_and_reports_unknown_count(self):
        provider = self.provider(None)
        with patch("tdx_provider.time.monotonic", side_effect=[0, 0, 1, 2, 21, 21]), patch.object(provider.worker, "call", side_effect=ValueError("timeout")) as call:
            values = provider.fetch("daily_batch", {"codes": ["600000", "600001"]})
        self.assertEqual(call.call_count, 1)
        self.assertEqual(call.call_args.kwargs["timeout"], 18)
        self.assertEqual(provider.unknown_invocations, 1)
        self.assertEqual(values, {"600000": [], "600001": []})

    def test_units_and_required_bar_fields(self):
        bars = parse_bars(self.bars(), True)
        self.assertEqual(bars[0]["day"], "2026-10-08 09:31:00")
        self.assertEqual(bars[0]["volume"], 100)
        self.assertEqual(bars[0]["amount"], 10100)
        for field in ("Amount", "Time"):
            raw = self.bars()
            raw.pop(field)
            with self.assertRaises(ValueError):
                parse_bars(raw, True)
        raw = self.bars()
        raw["Close"][0] = 103
        with self.assertRaises(ValueError):
            parse_bars(raw, True)

    def test_snapshot_units_and_missing_time(self):
        now = dt.datetime.now(TZ) - dt.timedelta(seconds=2)
        snap = {
            "Now": 101,
            "LastClose": 100,
            "Open": 100,
            "Max": 102,
            "Min": 99,
            "Volume": 10,
            "Amount": 2,
            "RefreshTime": now.strftime("%H%M%S"),
        }
        more = {"HqDate": now.strftime("%Y%m%d"), "Zsz": 100, "fHSL": 2, "fLianB": 1.5}
        q = parse_quotes(
            ["600000.SH"],
            {"600000.SH": snap},
            {"600000.SH": more},
            {"600000.SH": "浦发银行"},
        )["600000"]
        self.assertEqual((q["volume"], q["amount"], q["mktcap_bn"]), (1000, 20000, 10))
        more.pop("HqDate")
        self.assertEqual(
            parse_quotes(["600000.SH"], {"600000.SH": snap}, {"600000.SH": more}, {}),
            {},
        )

    def test_index_market_and_exact_minute_date(self):
        self.assertEqual(market_code("sh000001"), "000001.SH")
        self.assertEqual(market_code("000001"), "000001.SZ")
        self.assertEqual(market_code("920001"), "920001.BJ")
        sdk = Mock()
        sdk._clean.side_effect = lambda x: x
        sdk._time.side_effect = lambda x: x
        sdk._tdx().get_his_dats.return_value = self.bars()
        bars = execute(sdk, "minute", {"code": "600000", "date": "2026-10-08"})
        self.assertEqual(len(bars), 2)
        with self.assertRaises(ValueError):
            execute(sdk, "minute", {"code": "600000", "date": "2026-10-09"})

    def test_quote_cache_outside_session_and_failure_no_old_price(self):
        with tempfile.TemporaryDirectory() as tmp:
            runner = Mock(return_value={"600000": {"name": "浦发", "last": 10}})
            p = TDXProvider(
                Path(tmp) / "config",
                clock=lambda: dt.datetime(2026, 10, 10, 12, tzinfo=TZ),
                runner=runner,
            )
            p._config = {"token": "unit-key"}
            self.assertEqual(p.fetch("quote", {"code": "600000"})["last"], 10)
            p.fetch("quotes", {"codes": ["600000"]})
            self.assertEqual(runner.call_count, 1)
            p.cache.clear()
            runner.side_effect = RuntimeError("failed")
            with self.assertRaises(ValueError):
                p.fetch("quote", {"code": "600000"})
            with self.assertRaises(ValueError):
                p.fetch("quote", {"code": "600000"})
            self.assertEqual(runner.call_count, 2)

    def test_vwap_uses_same_source_minute_amount(self):
        q = {"time": "20261008150000", "prev_close": 99}
        with (
            patch.object(g, "fetch_quote", return_value=q),
            patch.object(
                g, "fetch_market_minute", return_value=parse_bars(self.bars(), True)
            ),
        ):
            r = g.fetch_intraday("600000")
        self.assertEqual(r["points"][-1]["avg"], 100.33)
        self.assertEqual(r["points"][-1]["vol"], 200)
        self.assertEqual(r["date"], "2026-10-08")
        self.assertTrue(r["vwap_valid"])

    def test_calendar_routes_dates_and_keeps_missing_bars_missing(self):
        from datasource import validate_data

        validate_data("calendar", ["2026-09-30", "2026-10-08"])
        sdk = Mock()
        sdk.get_trading_dates.return_value = ["20260930", "20261008"]
        self.assertEqual(execute(sdk, "calendar", {}), ["2026-09-30", "2026-10-08"])

    def test_batch_keeps_success_when_one_stock_has_no_history(self):
        sdk = Mock()
        sdk._time.side_effect = lambda x: x
        sdk._clean.side_effect = lambda x: x
        sdk._tdx().get_his_dats.side_effect = [self.bars(), {}]
        result = execute(
            sdk, "daily_batch", {"codes": ["600000", "600001"], "days": 60}
        )
        self.assertEqual(len(result["600000"]), 2)
        self.assertEqual(result["600001"], [])
        with patch.object(
            g, "fetch_kline_raw", side_effect=AssertionError("不能逐只重新启动 SDK")
        ):
            self.assertIn(
                "error", g.fetch_kline_analysis("600001", True, bars=result["600001"])
            )

    def test_future_review_pending_and_no_hit(self):
        g._WINDOW_CACHE.clear()
        with patch.object(g, "_trading_days", return_value=["2026-10-12"]):
            r = g.fetch_window_for_recommendation("600000", "2026-10-12", True)
        self.assertTrue(r["pending"])
        self.assertNotIn("hit", r)


if __name__ == "__main__":
    unittest.main()
