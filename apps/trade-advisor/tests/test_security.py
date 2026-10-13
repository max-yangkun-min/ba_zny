import os
import sys
import tempfile
import pathlib
import unittest
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "scripts"))
from user_security import Quota, SecurityError


class SecurityTests(unittest.TestCase):
    def test_quota_atomic_release_and_isolation(self):
        with tempfile.TemporaryDirectory() as d:
            q = Quota(d + "/quota.db")
            u = {"id": "u", "daily_limit": 3}

            def run(_):
                try:
                    return q.reserve(u)
                except SecurityError:
                    return None

            with ThreadPoolExecutor(max_workers=16) as pool:
                ids = [x for x in pool.map(run, range(30)) if x]
            self.assertEqual(len(ids), 3)
            self.assertEqual(q.status(u)["pending"], 3)
            q.finish(ids[0], False)
            q.finish(ids[1], True)
            self.assertEqual(q.status(u)["used"], 1)
            self.assertEqual(q.status(u)["remaining"], 1)
            self.assertEqual(
                q.status({"id": "other", "daily_limit": 3})["remaining"], 3
            )
            q2 = Quota(d + "/quota.db")
            self.assertEqual(q2.status(u)["used"], 1)
            q2.day = lambda: "2099-01-01"
            self.assertEqual(q2.status(u)["remaining"], 3)

    def test_gateway_guards(self):
        import user_security as sec
        from unittest.mock import patch

        with (
            tempfile.TemporaryDirectory() as d,
            patch.dict(os.environ, {"GAPUP_QUOTA_DB": d + "/quota.db"}),
        ):

            class Handler:
                def _json(self, obj, code=200):
                    self.result = (code, obj)

                def do_GET(self):
                    self._json({"shortlist": []})

                def do_POST(self):
                    self._json({"shortlist": []})

            sec.install(Handler)
            h = Handler()
            h.headers = {}
            h.path = "/api/gap-up/pool-analyze"
            h.do_GET()
            self.assertEqual(h.result[0], 401)
            with patch.object(
                sec,
                "authenticate",
                return_value={"id": "u", "role": "user", "daily_limit": 1},
            ):
                h.do_GET()
                self.assertEqual(h.result[0], 200)
                h.do_GET()
                self.assertEqual(h.result[0], 429)
                h.path = "/api/gap-up/rules-config"
                h.do_POST()
                self.assertEqual(h.result[0], 403)
                h.path = "/api/gap-up/tdx/config"
                h.do_POST()
                self.assertEqual(h.result[0], 403)
                h.path = "/api/gap-up/quote/600519"
                h.do_GET()
                self.assertEqual(h.result[0], 200)

    def test_admin_usage_is_guarded_and_day_scoped(self):
        import user_security as sec
        from unittest.mock import patch

        with (
            tempfile.TemporaryDirectory() as d,
            patch.dict(os.environ, {"GAPUP_QUOTA_DB": d + "/quota.db"}),
        ):

            class Handler:
                def _json(self, obj, code=200):
                    self.result = (code, obj)

                def do_GET(self):
                    raise AssertionError("usage must be handled by auth wrapper")

                def do_POST(self):
                    pass

            sec.install(Handler)
            q = Handler._analysis_quota
            u = {"id": "u", "role": "user", "daily_limit": 3}
            q.finish(q.reserve(u), True)
            q.reserve(u)
            h = Handler()
            h.headers = {}
            h.path = "/api/gap-up/quota/usage"
            with patch.object(sec, "authenticate", return_value=u):
                h.do_GET()
                self.assertEqual(h.result[0], 403)
            with patch.object(sec, "authenticate", return_value={**u, "role": "admin"}):
                h.do_GET()
                self.assertEqual(
                    h.result,
                    (200, {"date": q.day(), "users": {"u": {"used": 1, "pending": 1}}}),
                )
                q.day = lambda: "2099-01-01"
                h.do_GET()
                self.assertEqual(h.result[1]["users"], {})

    def test_pool_result_release(self):
        import user_security as sec
        from unittest.mock import patch

        with (
            tempfile.TemporaryDirectory() as d,
            patch.dict(os.environ, {"GAPUP_QUOTA_DB": d + "/quota.db"}),
        ):

            class Handler:
                def _json(self, obj, code=200):
                    self.result = (code, obj)

                def do_GET(self):
                    self._json(self.payload)

                def do_POST(self):
                    pass

            sec.install(Handler)
            h = Handler()
            h.headers = {}
            h.path = "/api/gap-up/pool-analyze"
            with patch.object(
                sec,
                "authenticate",
                return_value={"id": "u", "role": "user", "daily_limit": 1},
            ):
                for obj in [
                    {"data_insufficient": True, "shortlist": []},
                    {"ok": True},
                    {"shortlist": None},
                    {"error": "failed", "shortlist": []},
                ]:
                    h.payload = obj
                    h.do_GET()
                    self.assertEqual(h.result[0], 200)
                    h.path = "/api/gap-up/quota"
                    h.do_GET()
                    self.assertEqual(h.result[1]["remaining"], 1)
                    h.path = "/api/gap-up/pool-analyze"
                h.payload = {"shortlist": []}
                h.do_GET()
                h.path = "/api/gap-up/quota"
                h.do_GET()
                self.assertEqual(h.result[1]["used"], 1)


if __name__ == "__main__":
    unittest.main()
