"""Public manual-compaction submission and acknowledgement boundaries."""
from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
import pytest_asyncio
import socketio

from blade_agent.server import service_auth
from blade_agent.server import socketio_handlers as handlers
from blade_agent.server.runner_adapter import RunnerAdapter
from blade_agent.server.runner_client import RunnerInternalClient
from tests.test_compaction_manual import _manual_engine


@pytest_asyncio.fixture
async def manual_socket(tmp_path, monkeypatch):
    engine, _ = _manual_engine(tmp_path)
    calls = []

    def state_response(request):
        calls.append(json.loads(request.content))
        return httpx.Response(200, json={"status": "completed", "run_id": "prior", "log_seq": 8, "admission_log_seq": 8})

    client = RunnerInternalClient("http://runner.fixture")
    await client.close()
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(state_response))
    redis = SimpleNamespace(eval=AsyncMock(return_value="1-0"))
    engine.set_runner(RunnerAdapter(engine, redis, client, None))
    monkeypatch.setattr(service_auth, "_load_or_create_key", lambda: b"k" * 32)
    monkeypatch.setattr(handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(handlers, "_require_session_owner", AsyncMock(return_value=True))
    monkeypatch.setattr(handlers, "_license_ok", AsyncMock(return_value=True))
    monkeypatch.setattr(handlers, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda sid: None))
    monkeypatch.setattr(handlers, "get_session_message_queue", lambda: SimpleNamespace(set_run_starter=Mock()))
    sio = socketio.AsyncServer(async_mode="asgi", ping_interval=1, ping_timeout=1)
    sio.emit = AsyncMock()
    handlers.register_handlers(sio)
    try:
        yield SimpleNamespace(engine=engine, redis=redis, client=client, calls=calls,
                              handle=sio.handlers["/"]["chat:compact"], sio=sio)
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_public_manual_compaction_ack_only_waits_for_actual_submission(manual_socket):
    result = await manual_socket.handle("socket", {"session_id": "s1"})
    assert result == {"status": "accepted"}
    assert manual_socket.calls == [{"session_id": "s1"}, {"session_id": "s1", "include_pending": True}]
    manual_socket.redis.eval.assert_awaited_once()
    payload = json.loads(manual_socket.redis.eval.await_args.args[-1])
    assert payload["session_id"] == "s1" and payload["user_id"] == "user-1"
    assert payload["input"] == {"message": None, "start_reason": "manual-compaction"}
    assert payload["expected_admission_log_seq"] == 8
    assert payload["kind"] == "start" and payload["run_id"]
    manual_socket.sio.emit.assert_not_awaited()


@pytest.mark.asyncio
async def test_public_manual_compaction_returns_error_ack_when_state_query_fails(manual_socket):
    async def failed(request):
        return httpx.Response(503, text="internal transport unavailable")
    await manual_socket.client._client.aclose()
    manual_socket.client._client = httpx.AsyncClient(transport=httpx.MockTransport(failed))
    reply = await manual_socket.handle("socket", {"session_id": "s1"})
    assert reply["status"] == "error"
    manual_socket.redis.eval.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["full", "unknown"])
async def test_public_manual_compaction_delivery_failure_is_acknowledged_once(manual_socket, failure):
    if failure == "full":
        manual_socket.redis.eval.return_value = None
    else:
        manual_socket.redis.eval.side_effect = ConnectionError("private Redis address / secret-token")
    reply = await manual_socket.handle("socket", {"session_id": "s1"})
    assert reply["status"] == "error"
    assert reply["code"] == (503 if failure == "full" else "delivery_unknown")
    assert "private Redis" not in reply["message"] and "secret-token" not in reply["message"]
    manual_socket.redis.eval.assert_awaited_once()
    manual_socket.sio.emit.assert_not_awaited()


@pytest.mark.asyncio
async def test_public_manual_compaction_keeps_disabled_and_busy_replies(manual_socket):
    manual_socket.engine._config.compaction_ratio = 0
    assert (await manual_socket.handle("socket", {"session_id": "s1"}))["status"] == "disabled"
    manual_socket.redis.eval.assert_not_awaited()
    await manual_socket.client._client.aclose()
    manual_socket.client._client = httpx.AsyncClient(transport=httpx.MockTransport(
        lambda request: httpx.Response(200, json={"status": "running", "run_id": "busy"}),
    ))
    reply = await manual_socket.handle("socket", {"session_id": "s1"})
    assert reply["status"] == "error" and reply["code"] == 409
    manual_socket.redis.eval.assert_not_awaited()


@pytest.mark.process
@pytest.mark.asyncio
@pytest.mark.parametrize("unavailable", [False, True])
async def test_public_compaction_socket_wire_receives_ack_before_sdk_deadline(manual_socket, unavailable):
    """Actual Socket.IO packets exercise the public handler, not a fake ACK."""
    import asyncio
    import socket
    import uvicorn

    if unavailable:
        await manual_socket.client._client.aclose()
        manual_socket.client._client = httpx.AsyncClient(transport=httpx.MockTransport(
            lambda request: httpx.Response(503, text="private runner failure"),
        ))
    # Authentication is isolated above; do not start the application's unrelated
    # external services. The event registration and ACK serializer remain real.
    manual_socket.sio.on("connect", lambda sid, environ, auth=None: True)
    manual_socket.sio.on("disconnect", lambda sid, reason=None: None)
    app = socketio.ASGIApp(manual_socket.sio)
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    url = f"http://127.0.0.1:{listener.getsockname()[1]}"
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off", ws="none"))
    task = asyncio.create_task(server.serve(sockets=[listener]))
    client = socketio.AsyncClient()
    try:
        async def ready():
            while not server.started:
                if task.done():
                    await task
                await asyncio.sleep(0)
        await asyncio.wait_for(ready(), 2)
        await client.connect(url, transports=["polling"])
        reply = await client.call("chat:compact", {"session_id": "s1"}, timeout=1)
        assert reply["status"] == ("error" if unavailable else "accepted")
        if unavailable:
            assert reply["code"] == 503
            assert "private runner" not in reply["message"]
            manual_socket.redis.eval.assert_not_awaited()
        else:
            manual_socket.redis.eval.assert_awaited_once()
    finally:
        await manual_socket.sio.eio.disconnect()
        if client.connected:
            await client.disconnect()
        await manual_socket.sio.shutdown()
        server.should_exit = True
        await asyncio.wait_for(task, 5)
