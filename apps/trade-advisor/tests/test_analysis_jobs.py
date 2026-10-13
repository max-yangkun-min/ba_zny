import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from analysis_jobs import AnalysisJobs
from user_security import Quota


class JobTests(unittest.TestCase):
    def test_result_is_private_and_quota_charged_once(self):
        with TemporaryDirectory() as directory:
            quota = Quota(str(Path(directory) / "quota.db"))
            user = {"id": "one", "daily_limit": 3}
            jobs = AnalysisJobs()
            job = jobs.submit(
                user["id"], lambda: {"shortlist": []}, quota, quota.reserve(user)
            )
            jobs.jobs[job]["future"].result(timeout=2)
            self.assertIsNone(jobs.read("other", job))
            self.assertEqual(jobs.read("one", job)["status"], "done")
            self.assertEqual(jobs.read("one", job)["status"], "done")
            self.assertEqual(quota.status(user)["used"], 1)
            jobs.executor.shutdown()

    def test_failures_and_missing_data_refund_quota(self):
        with TemporaryDirectory() as directory:
            quota = Quota(str(Path(directory) / "quota.db"))
            user = {"id": "one", "daily_limit": 3}
            jobs = AnalysisJobs()

            def fail():
                raise ValueError("upstream failed")

            for analyze in (
                fail,
                lambda: {"shortlist": [], "data_insufficient": True},
                lambda: {"shortlist": [], "bad": float("nan")},
            ):
                job = jobs.submit("one", analyze, quota, quota.reserve(user))
                try:
                    jobs.jobs[job]["future"].result(timeout=2)
                except ValueError:
                    pass
                self.assertEqual(quota.status(user)["remaining"], 3)
            jobs.executor.shutdown()
