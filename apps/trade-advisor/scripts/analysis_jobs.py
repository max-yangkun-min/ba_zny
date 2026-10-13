"""Keep long industry analyses outside HTTP timeouts; results remain user-private."""

import json
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor


class AnalysisJobs:
    def __init__(self):
        self.executor = ThreadPoolExecutor(max_workers=2)
        self.lock = threading.Lock()
        self.jobs = {}

    def submit(self, user_id, analyze, quota, reservation):
        job_id = uuid.uuid4().hex
        with self.lock:
            now = time.time()
            self.jobs = {
                k: v
                for k, v in self.jobs.items()
                if not v["future"].done() or now - v["created"] < 3600
            }

            def run():
                success = False
                try:
                    result = analyze()
                    json.dumps(result, allow_nan=False)
                    success = (
                        isinstance(result, dict)
                        and not result.get("error")
                        and not result.get("data_insufficient")
                        and isinstance(result.get("shortlist"), list)
                    )
                    return result
                finally:
                    quota.finish(reservation, success)

            future = self.executor.submit(run)
            self.jobs[job_id] = {"user": user_id, "future": future, "created": now}
        return job_id

    def read(self, user_id, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job or job["user"] != user_id:
                return None
            future = job["future"]
        if not future.done():
            return {"status": "running"}
        try:
            return {"status": "done", "result": future.result()}
        except Exception:
            return {"status": "failed", "error": "行业分析失败，请重试"}


JOBS = AnalysisJobs()
