import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import historical_data as history


class SecurityCacheTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = patch.object(history, "ROOT", Path(self.temp.name))
        self.root.start()
        history.SECURITY_PENDING = False
        history.SECURITY_FAILED_AT = 0

    def tearDown(self):
        self.root.stop()
        self.temp.cleanup()

    def test_cold_lookup_warms_once_and_reuses_dated_cache_without_waiting(self):
        receipt = {
            "data": [{"code": "600000.SH"}],
            "fetched_at": "2026-10-19T01:00:00Z",
        }

        def fetch(*args, **kwargs):
            self.assertEqual(kwargs["timeout"], 120)
            with history.database() as connection:
                connection.execute(
                    "INSERT INTO evidence(cache_key,body,fetched_at,expires) VALUES(?,?,?,?)",
                    (
                        json.dumps(["securities", {}], sort_keys=True),
                        json.dumps(receipt),
                        receipt["fetched_at"],
                        time.time() + 86400,
                    ),
                )
            return receipt

        with (
            patch.object(history.threading, "Thread") as thread,
            patch.object(history, "_query", side_effect=fetch),
        ):
            for _ in range(3):
                with self.assertRaisesRegex(ValueError, "后台加载"):
                    history.query("securities", {})
            self.assertEqual(thread.call_count, 1)
            thread.call_args.kwargs["target"]()
            result = history.query("securities", {})
            self.assertTrue(result["reused"])
            self.assertEqual(result["fetched_at"], receipt["fetched_at"])
            self.assertEqual(thread.call_count, 1)

    def test_failed_warm_is_bounded_and_does_not_launch_repeated_requests(self):
        with (
            patch.object(history.threading, "Thread") as thread,
            patch.object(history, "_query", side_effect=ValueError("offline")),
        ):
            with self.assertRaisesRegex(ValueError, "后台加载"):
                history.query("securities", {})
            thread.call_args.kwargs["target"]()
            self.assertFalse(history.SECURITY_PENDING)
            with self.assertRaisesRegex(ValueError, "加载失败"):
                history.query("securities", {})
            self.assertEqual(thread.call_count, 1)
