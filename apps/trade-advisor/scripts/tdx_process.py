"""Serial SDK process with bounded calls; native crashes cannot kill the gateway."""

import json
import queue
import subprocess
import threading


class SDKProcess:
    def __init__(self, command):
        self.command = command
        self.lock = threading.RLock()
        self.process = None
        self.responses = None
        self.stopped = False

    def _start(self):
        process = subprocess.Popen(
            self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, encoding="utf-8",
        )
        responses = queue.Queue()

        def read():
            try:
                for line in process.stdout:
                    responses.put(line)
            finally:
                process.stdout.close()
                responses.put(None)

        threading.Thread(target=read, daemon=True, name="tdx-response").start()
        self.process, self.responses = process, responses

    def call(self, request, timeout=20):
        with self.lock:
            if self.stopped:
                raise ValueError("SDK worker is stopped")
            if self.process is None or self.process.poll() is not None:
                self.close()
                self._start()
            try:
                self.process.stdin.write(json.dumps(request, allow_nan=False) + "\n")
                self.process.stdin.flush()
                line = self.responses.get(timeout=timeout)
                if line is None:
                    raise ValueError("SDK worker exited")
                response = json.loads(line)
                if not isinstance(response, dict):
                    raise ValueError("Invalid SDK response")
                return response
            except Exception:
                self.close()
                raise ValueError("通达信SDK调用失败或超时") from None

    def close(self):
        with self.lock:
            process, self.process = self.process, None
            if process is not None:
                if process.poll() is None:
                    process.kill()
                process.wait(timeout=5)
                process.stdin.close()
            self.responses = None

    def shutdown(self):
        with self.lock:
            self.stopped = True
            self.close()
