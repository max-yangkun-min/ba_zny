import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from tdx_process import SDKProcess


WORKER = '''import json, os, sys, threading
count = 0
for line in sys.stdin:
    request = json.loads(line)
    if request.get("hang"):
        threading.Event().wait()
    count += 1
    if request.get("invalid"):
        print("invalid", flush=True)
    else:
        print(json.dumps({"data": {"pid": os.getpid(), "count": count}}), flush=True)
'''


class ProcessTests(unittest.TestCase):
    def test_reuses_one_process_for_twenty_batches(self):
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / "worker.py"
            script.write_text(WORKER)
            worker = SDKProcess([sys.executable, str(script)])
            try:
                responses = [worker.call({})["data"] for _ in range(20)]
                self.assertEqual(len({r["pid"] for r in responses}), 1)
                self.assertEqual(responses[-1]["count"], 20)
                worker.shutdown()
                with self.assertRaises(ValueError):
                    worker.call({})
                self.assertIsNone(worker.process)
            finally:
                worker.close()

    def test_timeout_and_invalid_response_restart_worker(self):
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / "worker.py"
            script.write_text(WORKER)
            worker = SDKProcess([sys.executable, str(script)])
            try:
                self.assertEqual(worker.call({})["data"]["count"], 1)
                for request in ({"hang": True}, {"invalid": True}):
                    with self.assertRaises(ValueError):
                        worker.call(request, timeout=0.05)
                    self.assertIsNone(worker.process)
                    self.assertEqual(worker.call({})["data"]["count"], 1)
            finally:
                worker.close()
