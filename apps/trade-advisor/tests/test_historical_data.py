from pathlib import Path
import datetime as dt
import json
import tempfile
import sys
import unittest
import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import historical_data as h


class HistoricalDataTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="trade-history-")
        self.root = patch.object(h, "ROOT", Path(self.tmp.name))
        self.root.start()

    def tearDown(self):
        self.root.stop()
        self.tmp.cleanup()

    def test_process_slot_wait_uses_the_request_deadline_without_late_subprocess(self):
        class Slots:
            def acquire(self, timeout):
                self.timeout = timeout
                return True
            def release(self):
                self.released = True
        slots = Slots()
        with patch.object(h, "QUERY_SLOTS", slots), patch.object(h.time, "monotonic", side_effect=[0, 1, 2, 21]), patch.object(h.subprocess, "run") as run:
            with self.assertRaises(ValueError):
                h.query("daily", {"code": "600000.SH", "start": "2024-01-02", "end": "2024-01-08"}, timeout=20)
        self.assertEqual(slots.timeout, 18)
        self.assertTrue(slots.released)
        run.assert_not_called()

    def test_same_query_coalesces_while_independent_queries_run_in_three_slots(self):
        release, started = threading.Event(), threading.Event()
        lock = threading.Lock()
        active, maximum, calls = 0, 0, []
        def run(*args, **kwargs):
            nonlocal active, maximum
            code = json.loads(kwargs["input"])["params"]["code"]
            with lock:
                calls.append(code)
                active += 1
                maximum = max(maximum, active)
                if active == 3:
                    started.set()
            self.assertTrue(release.wait(5))
            with lock:
                active -= 1
            return SimpleNamespace(stdout=json.dumps({"ok": True, "result": {"source": "fixture", "data": [{"date": "2024-01-02", "close": 10}]}}))
        params = {"start": "2024-01-02", "end": "2024-01-08"}
        # Create tables before concurrency, as normal gateway startup does.
        with h.database():
            pass
        with patch.object(h.subprocess, "run", side_effect=run), ThreadPoolExecutor(max_workers=6) as pool:
            futures = [pool.submit(h.query, "daily", {**params, "code": code}) for code in ["600000.SH", "600000.SH", "600001.SH", "600002.SH", "600003.SH", "600004.SH"]]
            try:
                self.assertTrue(started.wait(5), "independent queries were serialized")
                self.assertEqual(maximum, 3)
            finally:
                release.set()
            results = [f.result(timeout=5) for f in futures]
        self.assertEqual(len(calls), 5)
        self.assertEqual(maximum, 3)
        self.assertEqual(results[0]["sha256"], results[1]["sha256"])
        self.assertEqual(results[0]["fetched_at"], results[1]["fetched_at"])

    def test_cache_preserves_source_timestamp_and_original_versions(self):
        p = {"code": "600000.SH", "start": "2024-01-02", "end": "2024-01-08"}
        fixture = {
            "ok": True,
            "result": {
                "source": "unit fixture",
                "data": [{"date": "2024-01-02", "close": 10}],
            },
        }
        with patch.object(h.subprocess, "run") as run:
            run.return_value.stdout = json.dumps(fixture)
            first = h.query("daily", p)
            again = h.query("daily", p)
            self.assertEqual(run.call_count, 1)
            self.assertTrue(again["reused"])
            self.assertEqual(first["fetched_at"], again["fetched_at"])
            self.assertEqual(first["sha256"], again["sha256"])
        with h.database() as c:
            self.assertEqual(
                c.execute("SELECT count(*) FROM evidence").fetchone()[0], 1
            )

    def test_future_large_and_invalid_ranges_reject_without_network(self):
        with patch.object(h.subprocess, "run") as run:
            for p in [
                {"code": "600000.SH", "start": "2024-02-30", "end": "2024-03-01"},
                {"code": "600000.SH", "start": "2024-01-01", "end": "2099-01-01"},
                {"code": "600000.SH", "start": "2020-01-01", "end": "2024-01-01"},
            ]:
                with self.assertRaises(ValueError):
                    h.query("daily", p)
            run.assert_not_called()

    def test_snapshot_cannot_fill_earlier_decisions_and_only_stores_observations(self):
        data = {
            "fixture industry": {"code": "881333.SH", "members": {"600000": "fixture"}}
        }
        stamp = "2026-10-14T09:00:00+00:00"
        h.save_members(data, stamp)
        with self.assertRaises(ValueError):
            h.membership("fixture industry", "2026-10-14T14:30:00+08:00")
        with self.assertRaises(ValueError):
            h.membership("fixture industry", "2026-10-13T18:00:00+08:00")
        result = h.membership("fixture industry", "2026-10-14T18:00:00+08:00")
        self.assertTrue(result["coverage"]["observed_only"])
        self.assertFalse(result["coverage"]["effective_change_history_verified"])
        state = h.status()
        self.assertEqual(len(state["snapshots"]), 1)
        self.assertFalse(state["backtest_available"])
        self.assertEqual(state["watches"][0]["industry"], "fixture industry")

    def test_watch_limit_does_not_discard_manual_snapshot_records(self):
        for i in range(12):
            h.save_members(
                {
                    f"fixture {i}": {
                        "code": f"881{i:03}.SH",
                        "members": {"600000": "fixture"},
                    }
                },
                "2026-10-14T09:00:00+00:00",
            )
        self.assertEqual(len(h.status()["watches"]), 10)
        self.assertEqual(len(h.status()["snapshots"]), 12)

    def test_monitor_attempt_is_durable_and_missed_window_does_not_fetch(self):
        class Stop(BaseException):
            pass

        class Clock(dt.datetime):
            current = dt.datetime(2026, 10, 14, 9, 16, tzinfo=h.TZ)

            @classmethod
            def now(cls, tz=None):
                return cls.current.astimezone(tz) if tz else cls.current

        data = {"fixture": {"code": "881333.SH", "members": {"600000": "fixture"}}}
        h.save_members(data, "2026-10-13T09:00:00+00:00")
        with patch.object(h.threading, "Thread") as thread:
            h.start_monitor()
            target = thread.call_args.kwargs["target"]
        with (
            patch.object(h.dt, "datetime", Clock),
            patch.object(h, "query", return_value={"data": ["2026-10-14"]}),
            patch("tdx_provider.TDX.fetch", return_value=data) as fetch,
            patch("tdx_provider.TDX.cache", {}),
            patch.object(h.time, "sleep", side_effect=Stop),
        ):
            with self.assertRaises(Stop):
                target()
            self.assertEqual(fetch.call_count, 1)
            with self.assertRaises(Stop):
                target()
            self.assertEqual(fetch.call_count, 1)
        self.assertEqual(h.status()["watches"][0]["status"], "saved")
        with h.database() as c:
            c.execute("UPDATE watches SET checked_day=NULL")
        Clock.current = dt.datetime(2026, 10, 14, 10, 0, tzinfo=h.TZ)
        with (
            patch.object(h.dt, "datetime", Clock),
            patch("tdx_provider.TDX.fetch") as fetch,
            patch.object(h.time, "sleep", side_effect=Stop),
        ):
            with self.assertRaises(Stop):
                target()
            fetch.assert_not_called()
        self.assertEqual(h.status()["watches"][0]["status"], "skipped")


if __name__ == "__main__":
    unittest.main()
