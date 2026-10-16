from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import v2_data
from tdx_market import execute
from unittest.mock import Mock


class V2DataTests(unittest.TestCase):
    def test_industry_directory_uses_only_unique_tdx_industry_names(self):
        nodes = [
            {"code": "881333.SH", "name": "元器件"},
            {"code": "880001.SH", "name": "概念"},
            {"code": "881001.SH", "name": "重复"},
            {"code": "881002.SH", "name": "重复"},
        ]
        with patch.object(v2_data.TDX, "fetch", return_value={"nodes": nodes}):
            tree = v2_data.industry_tree()
        self.assertEqual(tree["groups"][0]["children"], ["元器件"])

    def test_unknown_industry_is_rejected_before_membership_request(self):
        with patch.object(
            v2_data.TDX,
            "fetch",
            return_value={"nodes": [{"code": "881333.SH", "name": "元器件"}]},
        ) as fetch:
            with self.assertRaisesRegex(ValueError, "元件"):
                v2_data.query(
                    {"key": "industry_members", "params": {"names": ["元件"]}}
                )
        self.assertEqual(fetch.call_count, 1)

    def test_corporate_action_iso_dates_are_not_silently_discarded(self):
        sdk = Mock()
        sdk._clean.return_value = {
            "Date": ["2026-10-12"],
            "Type": [1],
            "Value": [[0.1, 0, 0, 0]],
        }
        result = execute(
            sdk,
            "corporate_actions",
            {"code": "600000.SH", "start": "2026-10-08", "end": "2026-10-14"},
        )
        self.assertEqual(result["events"][0]["date"], "2026-10-12")
        sdk._clean.return_value = {"Date": ["2026-10-12"], "Type": [1], "Value": [[]]}
        with self.assertRaises(ValueError):
            execute(
                sdk,
                "corporate_actions",
                {"code": "600000.SH", "start": "2026-10-08", "end": "2026-10-14"},
            )

    def test_calendar_does_not_expose_future_dates(self):
        with patch.object(
            v2_data.TDX,
            "fetch",
            return_value=["2026-10-08", "2026-10-09", "2026-10-12"],
        ):
            result = v2_data.query({"key": "calendar", "params": {"end": "2026-10-09"}})
        self.assertEqual(result["data"], ["2026-10-08", "2026-10-09"])
        self.assertEqual(result["market_time"], "2026-10-09")

    def test_daily_forces_unadjusted_and_bounds_sdk_response(self):
        with patch.object(
            v2_data.TDX,
            "fetch",
            return_value=[
                {"date": "2026-10-08"},
                {"date": "2026-10-09"},
                {"date": "2026-10-12"},
            ],
        ) as fetch:
            result = v2_data.query(
                {
                    "key": "daily",
                    "params": {
                        "adjust": "front",
                        "start": "2026-10-09",
                        "end": "2026-10-09",
                    },
                }
            )
        self.assertEqual(fetch.call_args.args[1]["adjust"], "none")
        self.assertEqual(result["data"], [{"date": "2026-10-09"}])
        self.assertEqual(result["coverage"]["returned_count"], 1)

    def test_partial_quotes_record_missing_codes(self):
        with patch.object(v2_data.TDX, "fetch", return_value={"600000": {"last": 10}}):
            result = v2_data.query(
                {"key": "quotes", "params": {"codes": ["600000.SH", "600001.SH"]}}
            )
        self.assertEqual(result["missing"][0]["code"], "600001.SH")

    def test_empty_historical_prices_are_insufficient(self):
        with patch.object(v2_data.TDX, "fetch", return_value=[]):
            with self.assertRaises(ValueError):
                v2_data.query({"key": "daily", "params": {}})
