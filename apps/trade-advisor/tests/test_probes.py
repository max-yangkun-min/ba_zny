import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import probe_sources as p


class ProbeTests(unittest.TestCase):
    def test_wrong_date_is_not_success(self):
        s = next(s for s in p.specs() if s["name"] == "东财/涨停池/20260929")
        r = p.validate(
            s,
            json.dumps(
                {
                    "data": {
                        "qdate": 20260930,
                        "pool": [{"c": "600519", "n": "茅台", "p": 100}],
                    }
                }
            ),
        )
        self.assertFalse(r["usable"])
        self.assertIn("qdate", r["reason"])

    def test_member_pagination_fails_closed(self):
        s = next(s for s in p.specs() if s["kind"] == "members")
        r = p.validate(
            s,
            '<span class="page_info">1/10</span><a href="http://stockpage.10jqka.com.cn/600519/">茅台</a>',
        )
        self.assertEqual(r["rows"], 1)
        self.assertFalse(r["usable"])

    def test_missing_fields_and_time_unknown(self):
        s = {
            "kind": "json",
            "fields": ["code", "name", "trade", "changepercent"],
            "path": "",
            "date": None,
        }
        self.assertFalse(p.validate(s, json.dumps([{"code": "600519"}]))["usable"])
        r = p.validate(
            s,
            json.dumps([dict(code="600519", name="茅台", trade=100, changepercent=1)]),
        )
        self.assertTrue(r["usable"])
        self.assertIsNone(r["age_seconds"])
        self.assertFalse(r["timestamp_verified"])

    def test_known_failed_hosts_skip_to_provider_fallback(self):
        from unittest.mock import patch
        import gap_up_data as g

        health = {
            "stale": False,
            "sources": [
                dict(
                    url="http://" + host + "/api/qt/clist/get",
                    name=host,
                    success_rate=0,
                )
                for host in g.EM_HOSTS
            ],
        }
        with (
            patch.object(p, "health_snapshot", return_value=health),
            patch.object(g.urllib.request, "urlopen") as request,
        ):
            with self.assertRaisesRegex(RuntimeError, "各域名均失败"):
                g.http_get(
                    "http://push2delay.eastmoney.com/api/qt/clist/get?fields=f2",
                    force=True,
                )
            request.assert_not_called()
