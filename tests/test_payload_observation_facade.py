"""Observation reporting is best-effort; Python cancellation keeps its deadline."""
from __future__ import annotations

import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
import time

import httpx
import pytest

from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.core.tracing import build_trace_headers
from blade_agent.host.llm.payload_log import PayloadLoggingLLMClient, capture_final_request
from blade_agent.host.sessions.payload_log_store import PayloadLogStore

pytestmark = [pytest.mark.process, pytest.mark.asyncio]


@pytest.mark.parametrize("cancel", [False, True], ids=["timeout", "cancel"])
async def test_slow_reporting_does_not_hold_python_model_for_30_seconds(tmp_path, cancel):
    entered, release = threading.Event(), threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            entered.set()
            release.wait(3)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    serving = threading.Thread(target=server.serve_forever, daemon=True)
    serving.start()
    store = PayloadLogStore.for_workspace(tmp_path)
    loop_thread = threading.get_ident()

    class Transport:
        def request_sync(self, operation, payload, *, timeout):
            assert threading.get_ident() != loop_thread
            assert operation == "payloads/completed" and timeout == 0.5
            with httpx.Client(trust_env=False) as client:
                client.post(f"http://127.0.0.1:{server.server_port}", json=payload, timeout=timeout)

    class Model:
        default_model = "fixture"

        def prepare_history(self, messages, **kwargs):
            return messages

        async def complete(self, messages, **kwargs):
            capture_final_request({"messages": messages}, "http://fixture/chat")
            return {"role": "assistant", "content": "done"}

    store.set_transport(Transport())
    client = PayloadLoggingLLMClient(Model(), store)
    task = asyncio.create_task(client.complete([{"role": "user", "content": "x" * (256 << 10)}], config=LLMRequestConfig(extra_headers=build_trace_headers("s1", "run", "root"))))
    try:
        assert await asyncio.to_thread(entered.wait, 1)
        started = time.monotonic()
        if cancel:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 2)
        else:
            assert (await asyncio.wait_for(task, 2))["content"] == "done"
        assert time.monotonic() - started < 1.5
        # An injected shared transport is neither flushed globally nor closed.
        await store.aclose()
    finally:
        release.set()
        await asyncio.to_thread(server.shutdown)
        server.server_close()
        serving.join(1)
