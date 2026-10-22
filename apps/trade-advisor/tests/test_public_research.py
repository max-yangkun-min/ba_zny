import sys
import unittest
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import market_data
import public_research as public


class PublicResearchTests(unittest.TestCase):
    def test_exact_security_query_does_not_wait_for_whole_directory(self):
        receipt = {"data": [{"code": "600000.SH", "name": "浦发银行"}], "fetched_at": "2026-10-19T00:00:00Z"}
        with patch("historical_data.query", return_value=receipt) as history:
            data = market_data.query({"source": "baostock", "capability": "securities", "params": {"search": "600000"}})
            self.assertEqual(len(data["rows"]), 1)
            self.assertEqual(history.call_args.args, ("security", {"code": "600000.SH"}))

    def test_empty_tdx_action_wrapper_is_not_one_verified_event(self):
        from threading import RLock
        class Source:
            lock = RLock()
            cache = {}
            sdk_invocations = 0
            def fetch(self, key, params):
                return {"events": [], "verified": True}
        with patch.object(market_data, "TDX", Source()):
            data = market_data.query({"source": "tdx", "capability": "corporate_actions", "params": {"code": "600000.SH", "start": "2025-08-01", "end": "2025-08-08"}})
            self.assertEqual(data["rows"], [])
            self.assertTrue(data["missing"])
            self.assertFalse(data["pointInTimeVerified"])

    def test_metrics_keep_publication_period_and_revision_limit(self):
        class Rows:
            error_code = "0"
            fields = ["pubDate", "statDate", "roeAvg", "netProfit"]
            def __init__(self):
                self.used = False
            def next(self):
                if self.used:
                    return False
                self.used = True
                return True
            def get_row_data(self):
                return ["2025-08-29", "2025-06-30", "0.03", "123.5"]
        class BS:
            def query_profit_data(self, **kwargs):
                return Rows() if kwargs["quarter"] == 2 else Empty()
        class Empty(Rows):
            def next(self):
                return False
        result = public.financial_metrics(BS(), {"code": "600000.SH", "start": "2025-08-01", "end": "2025-08-31"})
        self.assertEqual(result["data"][0]["metrics"]["netProfit"], 123.5)
        self.assertIsNone(result["data"][0]["firstPublishedAt"])
        self.assertTrue(result["missing"])

    def test_sw_members_keep_explicit_market_and_do_not_map_tdx_names(self):
        try:
            import pandas as pd
        except ImportError:
            self.skipTest("Requires provider environment with pandas")
        directory = {"data": [{"code": "850111.SI", "name": "种子"}], "receipts": [], "source": "申万分类 / 乐咕乐股"}
        table = pd.DataFrame([{"股票代码": "000998.SZ", "股票简称": "隆平高科"}])
        with patch.object(public, "sw_directory", return_value=directory), patch.object(public, "get", return_value=b"table"), patch.object(pd, "read_html", return_value=[table]):
            result = public.sw_members({"names": ["850111.SI"]})
            self.assertEqual(result["data"][0]["code"], "000998.SZ")
            self.assertEqual(result["data"][0]["name"], "隆平高科")
            self.assertTrue(result["missing"])
            with self.assertRaises(ValueError):
                public.sw_members({"names": ["IT设备"]})

    def test_sw_pages_start_together_and_keep_industry_ownership(self):
        try:
            import pandas as pd
        except ImportError:
            self.skipTest("Requires provider environment with pandas")
        release, started = threading.Event(), threading.Event()
        lock, calls = threading.Lock(), []
        directory = {"data": [{"code": "850111.SI", "name": "种子"}, {"code": "850112.SI", "name": "其他"}], "receipts": [], "source": "fixture"}
        def get(url):
            with lock:
                calls.append(url)
                if len(calls) == 2:
                    started.set()
            self.assertTrue(release.wait(5))
            return ("600000.SH" if url.endswith("850111.SI") else "000001.SZ").encode()
        def table(text, **kwargs):
            return [pd.DataFrame([{"股票代码": text.read(), "股票简称": "fixture"}])]
        with patch.object(public, "sw_directory", return_value=directory), patch.object(public, "get", side_effect=get), patch.object(pd, "read_html", side_effect=table), ThreadPoolExecutor(max_workers=1) as pool:
            result = pool.submit(public.sw_members, {"names": ["850111.SI", "850112.SI"]})
            try:
                self.assertTrue(started.wait(5), "independent industry pages were serialized")
            finally:
                release.set()
            data = result.result(timeout=5)
        self.assertEqual([(r["industry_code"], r["code"]) for r in data["data"]], [("850111.SI", "600000.SH"), ("850112.SI", "000001.SZ")])
        self.assertEqual(len(data["receipts"]), 2)

    def test_news_bounds_deduplicates_and_never_relabels_unrelated_market_news(self):
        # Dependencies are in the dedicated provider environment, not the app runtime.
        try:
            import bs4  # noqa: F401
        except ImportError:
            self.skipTest("Requires provider environment with beautifulsoup4")
        html = b'<a href="/aboutus/mediacenter/hotandd/c/c_20260918_12.shtml">Market news</a><a href="/aboutus/mediacenter/hotandd/c/c_20260918_12.shtml">Duplicate</a>'
        params = {"start": "2026-01-01", "end": "2026-10-19"}
        with patch.object(public, "get", return_value=html):
            result = public.exchange_news(params)
            self.assertEqual(len(result["data"]), 1)
            self.assertEqual(result["data"][0]["scope"], "market")
            self.assertIsNone(result["data"][0]["firstPublishedAt"])
            self.assertEqual(public.exchange_news({**params, "code": "600000.SH"})["data"], [])
            self.assertTrue(result["receipts"][0]["sha256"])


if __name__ == "__main__":
    unittest.main()
