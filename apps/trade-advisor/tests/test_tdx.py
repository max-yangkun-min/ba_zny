import datetime as dt
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch, Mock
import urllib.request
from http.server import ThreadingHTTPServer

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from tdx_provider import TDXProvider, parse_funds, TZ
import gap_up_data as g
from datasource import DataSourceRouter


class TDXTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.now = dt.datetime(2026, 10, 9, 13, 1, tzinfo=TZ)
        self.runner = Mock(
            return_value={"600000": {"net": 20000, "ratio": 1, "source": "通达信"}}
        )
        self.p = TDXProvider(
            Path(self.tmp.name) / "private.json",
            clock=lambda: self.now.replace(hour=13, minute=1),
            runner=self.runner,
        )
        self.p.trade_day = lambda: [self.now.strftime("%Y-%m-%d")]

    def tearDown(self):
        self.tmp.cleanup()

    def test_private_config_and_rotation(self):
        self.p.save("unit-private-key")
        self.assertEqual(self.p.config.stat().st_mode & 0o777, 0o600)
        self.assertNotIn("unit-private-key", json.dumps(self.p.status()))
        self.assertNotIn("unit-private-key", self.p.redact("error unit-private-key"))
        self.assertEqual(self.runner.call_args.args[0], "configure")
        self.p.cache["old"] = ({}, 1)
        self.p.save("rotated-key")
        self.assertFalse(self.p.cache)

    def test_gate_cache_and_backoff(self):
        self.p.save("unit-private-key")
        self.runner.reset_mock()
        self.p.clock = lambda: self.now.replace(hour=12, minute=1)
        with self.assertRaises(ValueError):
            self.p.fetch("fund_batch", {"codes": ["600000"]})
        self.assertFalse(self.runner.called)
        self.p.clock = lambda: self.now.replace(hour=13, minute=1)
        self.p.fetch("fund_batch", {"codes": ["600000"]})
        self.p.fetch("fund_batch", {"codes": ["600000"], "force": True})
        self.assertEqual(self.runner.call_count, 1)
        self.p.cache.clear()
        self.runner.side_effect = RuntimeError("sensitive supplier error")
        for _ in range(2):
            with self.assertRaises(ValueError):
                self.p.fetch("fund_batch", {"codes": ["600000"]})
        self.assertEqual(self.runner.call_count, 2)

    def test_holiday_and_partial_negative_cache(self):
        self.p.save("unit-private-key")
        self.runner.reset_mock()
        self.p.trade_day = lambda: []
        with self.assertRaises(ValueError):
            self.p.fetch("fund_batch", {"codes": ["600000"]})
        self.assertFalse(self.runner.called)
        self.p.trade_day = lambda: [self.now.strftime("%Y-%m-%d")]
        self.p.fetch("fund_batch", {"codes": ["600000", "600001"]})
        with self.assertRaises(ValueError):
            self.p.fetch("fund_batch", {"codes": ["600001"]})
        self.assertEqual(self.runner.call_count, 1)

    def test_fund_units_time_and_missing(self):
        now = dt.datetime.now(TZ)
        date = now.strftime("%Y%m%d")
        clock = now.strftime("%H%M%S")
        result = parse_funds(
            {"600000.SH": {"HqDate": date, "Zjl_HB": "-2.5"}},
            {"600000.SH": {"RefreshTime": clock, "Amount": "100"}},
        )
        self.assertEqual(result["600000"]["net"], -25000)
        self.assertEqual(result["600000"]["ratio"], -2.5)
        self.assertEqual(result["600000"]["source_time"], date + clock)
        with self.assertRaises(ValueError):
            parse_funds(
                {"600000.SH": {"HqDate": "20010101", "Zjl_HB": "0"}},
                {"600000.SH": {"RefreshTime": clock, "Amount": "100"}},
            )
        with self.assertRaises(ValueError):
            parse_funds(
                {"600000.SH": {"HqDate": date}},
                {"600000.SH": {"RefreshTime": clock, "Amount": "100"}},
            )

    def test_unconfigured_failed_fallback_and_holdings(self):
        fallback = {"net": 7, "ratio": 2, "source": "东财"}
        with (
            patch("datasource.get_router", return_value=DataSourceRouter([self.p])),
            patch.object(g, "_fetch_stock_fund_em", return_value=fallback) as em,
        ):
            self.assertEqual(g.fetch_stock_fund("600000", 100, "time"), fallback)
            em.assert_called_once()
        self.p.save("unit-private-key")
        self.runner.side_effect = RuntimeError("failure")
        with (
            patch("datasource.get_router", return_value=DataSourceRouter([self.p])),
            patch.object(g, "_fetch_stock_fund_em", return_value=fallback),
        ):
            self.assertEqual(g.fetch_stock_fund("600000", 100, "time"), fallback)
        self.runner.reset_mock()
        with patch("datasource.get_router", return_value=DataSourceRouter([self.p])):
            self.assertIsNone(g.fetch_quote("600000"))
        self.assertTrue(self.runner.called)

    def test_http_never_echoes_secret(self):
        import gap_up_server as server

        with (
            patch("tdx_provider.TDX", self.p),
            patch(
                "user_security.authenticate",
                return_value={"id": "test-admin", "role": "admin", "daily_limit": 3},
            ),
        ):
            srv = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
            th = threading.Thread(target=srv.serve_forever, daemon=True)
            th.start()
            try:
                base = f"http://127.0.0.1:{srv.server_port}/api/gap-up/tdx/"
                req = urllib.request.Request(
                    base + "config",
                    data=json.dumps({"token": "unit-private-key"}).encode(),
                    headers={"Content-Type": "application/json"},
                )
                self.assertNotIn(
                    b"unit-private-key", urllib.request.urlopen(req).read()
                )
                self.assertNotIn(
                    b"unit-private-key", urllib.request.urlopen(base + "config").read()
                )
                local = urllib.request.Request(
                    base + "config",
                    data=b'{"token":"unit-private-key"}',
                    headers={
                        "Content-Type": "application/json",
                        "Origin": "http://localhost:21030",
                    },
                )
                self.assertNotIn(
                    b"unit-private-key", urllib.request.urlopen(local).read()
                )
                cross = urllib.request.Request(
                    base + "config",
                    data=b'{"token":"blocked-key"}',
                    headers={
                        "Content-Type": "application/json",
                        "Origin": "https://untrusted.invalid",
                    },
                )
                with self.assertRaises(urllib.error.HTTPError) as error:
                    urllib.request.urlopen(cross)
                self.assertEqual(error.exception.code, 403)
                self.assertEqual(
                    json.loads(self.p.config.read_text())["token"], "unit-private-key"
                )
            finally:
                srv.shutdown()
                srv.server_close()
                th.join()

    def test_market_tdx_and_eastmoney_fallback(self):
        date = self.now.strftime("%Y-%m-%d")
        self.p.save("unit-private-key")
        payload = {
            "qdate": date.replace("-", ""),
            "source": "通达信",
            "source_time": "20261009130100",
            "pool": [
                {
                    "c": "600000",
                    "n": "A",
                    "fbt": 93000,
                    "zbc": 2,
                    "lbc": None,
                    "zdp": 10,
                }
            ],
        }
        self.runner.return_value = payload
        router = DataSourceRouter([self.p])
        with (
            patch("datasource.get_router", return_value=router),
            patch.object(g, "fetch_quote", return_value=None),
            patch.object(g, "_trading_days", return_value=[date]),
            patch.object(g, "fetch_kline_raw", return_value=[]),
            patch.object(
                g, "http_get", side_effect=AssertionError("TDX成功不调用东财")
            ),
        ):
            out = g.fetch_market_temp(analysis_date=date)
            self.assertEqual(out["limit_up_count"], 1)
            self.assertIsNone(out["max_boards"])
            self.assertEqual(out["pool_source"], "通达信")
            self.assertEqual(out["pool"][0]["break_count"], 2)
        self.p.cache.clear()
        self.runner.side_effect = RuntimeError("failed")
        payload.pop("source")
        payload.pop("source_time")
        payload["pool"][0]["lbc"] = 2
        with (
            patch("datasource.get_router", return_value=router),
            patch.object(g, "fetch_quote", return_value=None),
            patch.object(g, "_trading_days", return_value=[date]),
            patch.object(g, "fetch_kline_raw", return_value=[]),
            patch.object(
                g, "http_get", return_value=json.dumps({"data": payload})
            ) as em,
        ):
            out = g.fetch_market_temp(analysis_date=date)
            self.assertEqual(out["limit_up_count"], 1)
            self.assertIn("东财", out["pool_source"])
            em.assert_called_once()

    def test_native_comma_full_market_and_missing_boards(self):
        import tdx_worker as worker

        now = dt.datetime.now(TZ)
        date = now.strftime("%Y%m%d")
        clock = now.strftime("%H%M%S")
        codes = ["600000.SH", "600001.SH", "600002.SH"]
        native = Mock()
        native.get_zdt_data.return_value = {
            "Value": {
                c: {
                    "ZDTStatusNow": "1",
                    "TimeNow": clock,
                    "FirstTimeZT": "93000",
                    "OpenTimesZT": "2",
                }
                for c in codes
            }
        }
        sdk = Mock()
        sdk._clean.side_effect = lambda x: x
        sdk._tdx.return_value = native
        sdk.get_domain_sorthq.return_value = {
            "Code": codes,
            "Name": ["A", "B", "*ST低价"],
            "Now": ["11", "11", "0.29"],
            "ZAF": ["10", "10", "3.57"],
        }
        sdk.get_more_info_batch.return_value = {
            c: {
                "HqDate": date,
                "ZTPrice": "0.29" if c == "600002.SH" else "11",
                "FCAmo": "12",
            }
            for c in codes
        }
        sdk.get_more_info.return_value = {"HqDate": date}
        sdk.get_market_snapshot.return_value = {"RefreshTime": clock}
        pkg = Path(self.tmp.name) / "pkg"
        (pkg / "lib").mkdir(parents=True)
        (pkg / "__init__.py").touch()
        (pkg / "lib/TdxAiData.ini").write_text(
            "[Token]\ntoken=\nTOKEN=old-runtime-value\n"
        )
        self.p.save("unit-private-key")
        with (
            patch.dict(sys.modules, {"tdxaidata": type("SDK", (), {"tqs": sdk})}),
            patch.object(
                worker.importlib.util,
                "find_spec",
                return_value=type("Spec", (), {"origin": str(pkg / "__init__.py")})(),
            ),
        ):
            result = worker.execute(
                {"key": "limit_events", "params": {}, "config": str(self.p.config)}
            )
        native.get_zdt_data.assert_called_once_with("600000.SH,600001.SH,600002.SH")
        self.assertEqual(len(result["pool"]), 3)
        self.assertIsNone(result["pool"][0]["lbc"])
        self.assertEqual(result["source"], "通达信")
        self.assertEqual(result["pool"][0]["zbc"], 2)
        self.assertEqual(sdk.get_domain_sorthq.call_args.kwargs["wantnum"], 200)


if __name__ == "__main__":
    unittest.main()
