import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import industry_sources as s
import gap_up_data as g


class IndustryTests(unittest.TestCase):
    def page(self, number, code, total=2):
        return f'<h3>半导体<span>881121</span></h3><a href="https://upass.10jqka.com.cn/login">登录</a><a href="http://stockpage.10jqka.com.cn/{code}/">股票</a><span class="page_info">{number}/{total}</span>'

    def test_standard_pages_not_ajax_and_login_link_is_not_login_wall(self):
        calls = []

        def get(url, **kwargs):
            calls.append(url)
            return (
                self.page(2, "600002") if "page/2/" in url else self.page(1, "600001")
            )

        with patch.object(s.time, "sleep"):
            r = s.ths_members({"code": "881121", "name": "半导体"}, get, True)
        self.assertTrue(r["complete"])
        self.assertEqual(set(r["members"]), {"600001", "600002"})
        self.assertTrue(calls[1].endswith("/code/881121/page/2/"))

    def test_duplicate_page_is_not_full_coverage(self):
        with patch.object(s.time, "sleep"):
            r = s.ths_members(
                {"code": "881121", "name": "半导体"},
                lambda *a, **k: self.page(1, "600001"),
                True,
            )
        self.assertFalse(r["complete"])
        self.assertEqual(len(r["members"]), 1)

    def test_tdx_identifier_never_reaches_ths(self):
        calls = []
        r = s.ths_members(
            {"code": "881319.SH", "name": "半导体"}, lambda *a, **k: calls.append(a)
        )
        self.assertEqual(r["members"], {})
        self.assertFalse(calls)

    def test_generic_stock_table_is_not_industry_membership(self):
        page = '<h3>全部股票<span>000000</span></h3><a href="http://stockpage.10jqka.com.cn/600519/">贵州茅台</a>'
        with patch.object(s.time, "sleep"):
            r = s.ths_members(
                {"code": "881121", "name": "半导体"}, lambda *a, **k: page
            )
        self.assertEqual(r["members"], {})
        self.assertFalse(r["complete"])

    def test_em_is_industry_only_and_records_approximation(self):
        def get(url, **kw):
            if "10jqka" in url:
                return '<script>location.href="//upass.10jqka.com.cn/login"</script>'
            if "m:90+t:2" in url:
                return json.dumps(
                    {"data": {"total": 1, "diff": [{"f12": "BK1", "f14": "半导体"}]}}
                )
            if "b:BK1" in url:
                return json.dumps(
                    {"data": {"total": 1, "diff": [{"f12": "600001", "f14": "股票"}]}}
                )
            self.fail("unexpected source")

        with patch.object(s.time, "sleep"):
            rows, meta = s.resolve_members(
                {"code": "881121", "name": "半导体"},
                get,
                lambda: {},
                lambda *a, **k: [],
                True,
            )
        self.assertEqual(set(rows), {"600001"})
        self.assertTrue(meta["approximate"])
        self.assertIn("东财同名", meta["source"])

    def test_broad_sina_is_intersected_with_verified_members(self):
        def get(url, **kwargs):
            if "eastmoney" in url:
                raise ValueError("offline")
            if "page/2/" in url:
                return '<script>location.href="//upass.10jqka.com.cn/login"</script>'
            return self.page(1, "600001")

        with patch.object(s.time, "sleep"):
            rows, meta = s.resolve_members(
                {"code": "881121", "name": "半导体"},
                get,
                lambda: {"电子器件": "new_dzqj"},
                lambda *a, **k: [
                    {"code": "600001", "name": "范围内"},
                    {"code": "600999", "name": "范围外"},
                ],
                True,
            )
        self.assertEqual(set(rows), {"600001"})
        self.assertFalse(meta["complete"])
        self.assertIn("交集", meta["source"])

    def test_latest_pool_proxy_uses_current_date_without_historical_call(self):
        with patch.object(g, "http_get", side_effect=AssertionError("不得读取历史池")):
            r = g.fetch_profit_effect(
                "2026-09-30",
                {"qdate": 20260930, "pool": [{"zdp": 10}, {"zdp": 20}]},
                "2026-09-30",
            )
        self.assertEqual(r["value"], 15)
        self.assertTrue(r["approximate"])
        self.assertIsNone(
            g.fetch_profit_effect(
                "2026-09-30", {"qdate": 20260929, "pool": [{"zdp": 10}]}, "2026-09-30"
            )
        )

    def test_no_market_components_stays_unknown(self):
        r = g.compute_market_env_score({}, None, False, {})
        self.assertIsNone(r["score"])
        self.assertEqual(r["valid_components"], 0)

    def test_stock_fund_date_mismatch_does_not_fill_zero(self):
        with patch.object(
            g,
            "http_get",
            return_value=json.dumps({"data": {"klines": ["2026-09-29,0,1,2,3,4"]}}),
        ):
            self.assertIsNone(
                g.fetch_stock_fund("600001", 1000, "20260930150000", True)
            )

    def test_missing_fund_does_not_create_false_structure_evidence(self):
        dims = {
            k: {"score": 70}
            for k in ("tech", "chip", "fund", "news", "sentiment", "sector")
        }
        dims["fund"]["score"] = None
        self.assertIsNone(g.compute_dim_structure_raw(dims, {}, {}, {}))

    def test_sina_missing_a_verified_member_does_not_remove_it(self):
        ths = {
            "members": {"600001": "成员1", "600002": "成员2"},
            "complete": False,
            "error": "分页限制",
            "pages": [],
        }
        with (
            patch.object(s, "ths_members", return_value=ths),
            patch.object(s, "em_industries", side_effect=ValueError("offline")),
        ):
            rows, meta = s.resolve_members(
                {"code": "881121", "name": "半导体"},
                None,
                lambda: {"电子器件": "node"},
                lambda *a, **k: [
                    {"code": "600001", "name": "成员1"},
                    {"code": "600999", "name": "范围外"},
                ],
            )
        self.assertEqual(set(rows), {"600001", "600002"})
        self.assertFalse(meta["complete"])
