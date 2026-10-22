import datetime as dt
import threading
from concurrent.futures import ThreadPoolExecutor
import unittest
from unittest.mock import patch
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import market_data
from tdx_worker import CountedSDK, SDK_INVOCATIONS


class MarketBoundaryTests(unittest.TestCase):
    def test_public_batches_share_three_workers_and_keep_order_partial_failures_and_time(self):
        release, started = threading.Event(), threading.Event()
        lock = threading.Lock()
        active, maximum, calls = 0, 0, []
        def history(key, params, timeout):
            nonlocal active, maximum
            code = params["code"]
            with lock:
                active += 1
                maximum = max(maximum, active)
                calls.append(code)
                if active == 3:
                    started.set()
            try:
                self.assertTrue(release.wait(5))
                if code == "600001.SH":
                    raise ValueError("fixture missing")
                return {"data": [{"date": "2026-10-20", "close": 10}], "fetched_at": "2026-10-20T00:00:00Z"}
            finally:
                with lock:
                    active -= 1
        def query(codes):
            return market_data.query({"source": "baostock", "capability": "daily", "params": {"codes": codes, "start": "2026-10-19", "end": "2026-10-20"}})
        with patch("historical_data.query", side_effect=history), ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(query, ["600000.SH", "600001.SH", "600002.SH", "600003.SH"])
            second = pool.submit(query, ["600004.SH", "600005.SH"])
            try:
                self.assertTrue(started.wait(5), "same-batch requests were serialized")
                self.assertEqual(maximum, 3)
            finally:
                release.set()
            a, b = first.result(timeout=5), second.result(timeout=5)
        self.assertEqual(maximum, 3)
        self.assertEqual(len(calls), 6)
        self.assertEqual([r["code"] for r in a["rows"]], ["600000.SH", "600002.SH", "600003.SH"])
        self.assertEqual([r["code"] for r in b["rows"]], ["600004.SH", "600005.SH"])
        self.assertEqual(a["missing"][0]["code"], "600001.SH")
        self.assertEqual(a["fetchedAt"], "2026-10-20T00:00:00Z")

    def test_expired_queued_batch_never_fetches_remaining_symbols(self):
        release, started = threading.Event(), threading.Event()
        lock = threading.Lock()
        now, calls = [0], []
        def history(key, params, timeout):
            with lock:
                calls.append(params["code"])
                if len(calls) == 3:
                    started.set()
            self.assertTrue(release.wait(5))
            return {"data": [{"date": "2026-10-20", "close": 10}], "fetched_at": "original"}
        with patch("historical_data.query", side_effect=history), patch("market_data.time.monotonic", side_effect=lambda: now[0]), ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(market_data.query, {"source": "baostock", "capability": "daily", "params": {"codes": [f"60000{i}.SH" for i in range(6)]}})
            try:
                self.assertTrue(started.wait(5))
                now[0] = 71
            finally:
                release.set()
            result = future.result(timeout=5)
        self.assertEqual(len(calls), 3)
        self.assertEqual(len(result["rows"]), 3)
        self.assertEqual(len(result["missing"]), 3)

    def test_security_search_uses_a_cached_public_directory_without_tdx_or_historical_claims(self):
        receipt = {"fetched_at": "2026-10-19T01:00:00Z", "data": [{"code": "600000.SH", "name": "浦发银行", "listedAt": "1999-11-10", "delistedAt": None, "status": "1"}, {"code": "000001.SZ", "name": "平安银行", "listedAt": "1991-04-03", "delistedAt": None, "status": "1"}]}
        with patch("historical_data.query", return_value=receipt) as history, patch.object(market_data.TDX, "fetch") as tdx:
            result = market_data.query({"source": "baostock", "capability": "securities", "params": {"search": "浦发", "limit": 20}})
            self.assertEqual([r["code"] for r in result["rows"]], ["600000.SH"])
            self.assertFalse(result["pointInTimeVerified"])
            self.assertIsNone(result["availableAt"])
            self.assertEqual(history.call_args.args, ("securities", {}))
            self.assertEqual(market_data.query({"source": "baostock", "capability": "securities", "params": {"search": "SZ", "limit": 1}})["rows"][0]["code"], "000001.SZ")
            tdx.assert_not_called()
        with patch("historical_data.query") as history:
            with self.assertRaises(ValueError):
                market_data.query({"source": "baostock", "capability": "securities", "params": {"search": "", "limit": 20}})
            history.assert_not_called()

    def test_free_history_retains_units_missing_prices_and_never_calls_tdx(self):
        receipt = {"source": "BaoStock", "fetched_at": "2026-10-16T01:00:00+00:00",
                   "data": [{"date": "2024-01-02", "close": None, "tradestatus": "0", "missing_reason": "停牌缺价"}], "missing": []}
        with patch("historical_data.query", return_value=receipt) as history, patch.object(market_data.TDX, "fetch") as tdx:
            result = market_data.query({"source": "baostock", "capability": "daily", "params": {"codes": ["600000.SH"], "start": "2024-01-01", "end": "2024-01-03"}})
            self.assertEqual(result["source"], "BaoStock")
            self.assertIsNone(result["rows"][0]["close"])
            self.assertEqual(result["rows"][0]["tradestatus"], "0")
            self.assertEqual(result["sdkInvocations"], 0)
            self.assertFalse(result["pointInTimeVerified"])
            self.assertEqual(result["fetchedAt"], receipt["fetched_at"])
            self.assertTrue(result["missing"])
            self.assertLessEqual(history.call_args.kwargs["timeout"], 20)
            tdx.assert_not_called()

    def test_free_calendar_can_prove_a_non_trading_day_without_inventing_missing_data(self):
        with patch("historical_data.query", return_value={"source": "BaoStock", "fetched_at": "2026-10-16T01:00:00+00:00", "data": [], "missing": []}):
            result = market_data.query({"source": "baostock", "capability": "calendar", "params": {"start": "2024-01-01", "end": "2024-01-01"}})
            self.assertEqual(result["rows"], [])
            self.assertEqual(result["missing"], [])

    def test_tencent_price_check_does_not_claim_unverified_volume_units(self):
        receipt = {"fetched_at": "2026-10-16T01:00:00+00:00", "data": [{"date": "2024-01-02", "open": 10, "close": 11, "high": 12, "low": 9, "amount": 123}], "missing": []}
        with patch("historical_data.query", return_value=receipt), patch.object(market_data.TDX, "fetch") as tdx:
            result = market_data.query({"source": "tencent", "capability": "daily", "params": {"codes": ["600000.SH"], "start": "2024-01-01", "end": "2024-01-03"}})
            self.assertEqual(result["rows"][0]["close"], 11)
            self.assertIsNone(result["rows"][0]["volume"])
            self.assertIsNone(result["rows"][0]["amount"])
            self.assertEqual(result["rows"][0]["raw"]["amount"], 123)
            tdx.assert_not_called()

    def test_intraday_time_retains_local_market_timezone(self):
        self.assertEqual(market_data._stamp("2026-10-16 14:30:00"), "2026-10-16T14:30:00+08:00")

    def test_actual_sdk_calls_are_counted_including_failure(self):
        class SDK:
            version = "test"

            def read(self, code):
                return code

            def fail(self):
                raise ValueError("provider-error")

        SDK_INVOCATIONS.clear()
        sdk = CountedSDK(SDK())
        self.assertEqual(sdk.read("600000.SH"), "600000.SH")
        self.assertEqual(sdk.version, "test")
        with self.assertRaises(ValueError):
            sdk.fail()
        self.assertEqual(SDK_INVOCATIONS, {"read": 1, "fail": 1})

    def test_daily_timeout_is_missing_with_unknown_sdk_count_and_cached_rows_keep_time(self):
        from tdx_provider import TDXProvider
        provider = TDXProvider(config="/nonexistent/tdx.json")
        provider._config = {"token": "fixture"}
        self.addCleanup(provider.worker.shutdown)
        with patch.object(market_data, "TDX", provider), patch.object(provider.worker, "call", side_effect=ValueError("timeout")) as call:
            result = market_data.query({"source": "tdx", "capability": "daily", "params": {"codes": ["600000.SH", "600001.SH"], "days": 60}})
            self.assertEqual(result["rows"], [])
            self.assertEqual(len(result["missing"]), 2)
            self.assertIsNone(result["sdkInvocations"])
            self.assertEqual(call.call_count, 1)
        provider.daily_retry_at = 0
        provider.market_retry.clear()
        provider.runner = lambda key, params: [{"date": "2026-10-20", "close": 10}]
        with patch.object(market_data, "TDX", provider):
            with patch("time.time", return_value=1000):
                first = market_data.query({"source": "tdx", "capability": "daily", "params": {"codes": ["600000.SH"], "days": 60}})
            with patch("time.time", return_value=1010):
                second = market_data.query({"source": "tdx", "capability": "daily", "params": {"codes": ["600000.SH", "600001.SH"], "days": 60}})
            self.assertEqual(first["fetchedAt"], second["fetchedAt"])
            self.assertEqual(len(second["rows"]), 2)

    def test_partial_batch_normalizes_identity_and_does_not_hide_missing(self):
        class TDX:
            lock = threading.RLock()
            sdk_invocations = 0
            cache = {}

            def fetch(self, key, params):
                self.sdk_invocations += 2
                self.last = key, params
                return {"600000": [{"date": "2026-10-15", "close": 10}], "000001": []}

        source = TDX()
        with patch.object(market_data, "TDX", source):
            result = market_data.query({"source": "tdx", "capability": "daily", "params": {"codes": ["600000.SH", "000001.SZ"]}})
            self.assertEqual(result["rows"][0]["code"], "600000.SH")
            self.assertEqual(result["missing"][0]["code"], "000001.SZ")
            self.assertEqual(result["sdkInvocations"], 2)
            self.assertEqual(source.last[1]["adjust"], "none")
            self.assertFalse(result["pointInTimeVerified"])
            self.assertIsNone(result["availableAt"])

    def test_quote_reuse_keeps_original_fetch_time(self):
        class TDX:
            lock = threading.RLock()
            sdk_invocations = 5
            cache = {("quote", "600000.SH"): ({}, 1000)}

            def fetch(self, _key, _params):
                return {"600000": {"last": 10, "time": "20261016100000"}}

        with patch.object(market_data, "TDX", TDX()):
            r = market_data.query({"source": "tdx", "capability": "quotes", "params": {"codes": ["600000.SH"]}})
            self.assertEqual(dt.datetime.fromisoformat(r["fetchedAt"]).timestamp(), 1000)
            self.assertEqual(r["sdkInvocations"], 0)
            self.assertEqual(r["marketTime"], "2026-10-16T10:00:00+08:00")

    def test_cutoff_and_unknown_source_stop_before_fetch(self):
        with patch.object(market_data.TDX, "fetch") as fetch:
            with self.assertRaises(ValueError):
                market_data.query({"source": "tdx", "capability": "members", "asOf": "2021-01-04T15:00:00+08:00"})
            with self.assertRaises(ValueError):
                market_data.query({"source": "sw", "capability": "members"})
            fetch.assert_not_called()
