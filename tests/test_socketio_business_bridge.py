"""The HTTP bridge executes once and carries real binary/ACK values."""
import asyncio
import json
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from blade_agent.server import deps
from blade_agent.server.service_auth import require_service_auth
from blade_agent.server.socketio_bridge import BusinessSocket, decode, encode, PREFIX


@pytest.mark.asyncio
async def test_heartbeat_reports_caller_disconnect():
    bridge = BusinessSocket()
    app = FastAPI()
    app.include_router(bridge.router())
    app.dependency_overrides[require_service_auth] = lambda: None
    sent = []

    async def receive():
        return {"type": "http.disconnect"}

    async def send(message):
        sent.append(message)

    try:
        await app(
            {
                "type": "http",
                "method": "POST",
                "path": "/api/internal/socket/heartbeat",
                "headers": [],
                "query_string": b"",
            },
            receive,
            send,
        )
        assert sent[0]["status"] == 499
    finally:
        await bridge.client.aclose()


@pytest.mark.asyncio
async def test_ordered_begin_keeps_stop_and_binary_ack_available(monkeypatch):
    redis = AsyncMock()
    monkeypatch.setattr(deps, "get_runner_redis", lambda: redis)
    bridge = BusinessSocket()
    bridge.worker = "http://worker"
    started, stop = asyncio.Event(), asyncio.Event()
    binding, register = asyncio.Event(), asyncio.Event()
    received = []

    async def bind(*args):
        assert args[2:] == (
            PREFIX + "sid:sid", PREFIX + "workers:sid", "instance", "alice", bridge.worker, 30,
        )
        binding.set()
        await register.wait()
        return 1

    redis.eval.side_effect = bind

    @bridge.on("asr:start")
    async def start(sid, payload):
        started.set()
        await stop.wait()
        return ({"stopped": True}, b"\x00\xff")

    @bridge.on("asr:audio")
    async def audio(sid, payload):
        received.append(payload["pcm"])
        return payload

    @bridge.on("asr:stop")
    async def stop_asr(sid):
        stop.set()

    app = FastAPI()
    app.include_router(bridge.router())
    app.dependency_overrides[require_service_auth] = lambda: None
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://worker") as client:
        identity = {
            "instance": "instance", "username": "Alice", "user_id": "alice",
            "auth_token": "private", "access_host": {"host": "example.net", "scheme": "https", "port": 443},
        }
        first = {"sid": "sid", "event": "asr:start", "request_id": "one", "args": encode([{}]), "identity": identity}
        pending = asyncio.create_task(client.post("/api/internal/socket/begin", json=first))
        await asyncio.wait_for(binding.wait(), timeout=1)
        retry = asyncio.create_task(client.post("/api/internal/socket/begin", json=first))
        register.set()
        for response in await asyncio.gather(pending, retry):
            assert response.json() == {"generation": bridge.generation}
        assert redis.eval.await_count == 2
        assert len(bridge.sessions) == 1
        assert started.is_set()
        session = await bridge.get_session("sid")
        assert session["auth_token"] == "private" and session["access_host"].origin == "https://example.net:443"

        for pcm in [b"\x00\xff", b"\x01\x00"]:
            response = await client.post("/api/internal/socket/call", json={"sid": "sid", "event": "asr:audio", "generation": bridge.generation, "args": encode([{"pcm": pcm, "request_id": "recording"}])})
            assert decode(response.json()["result"])[0]["pcm"] == pcm
        await client.post("/api/internal/socket/call", json={"sid": "sid", "event": "asr:stop", "generation": bridge.generation, "args": encode([])})
        response = await client.post("/api/internal/socket/result", json={"request_id": "one"})
        assert decode(response.json()) == [{"stopped": True}, b"\x00\xff"]
        assert received == [b"\x00\xff", b"\x01\x00"]
        assert not bridge.jobs
    await bridge.client.aclose()


@pytest.mark.asyncio
async def test_only_real_browser_callback_finishes_delivery(monkeypatch):
    redis = AsyncMock()
    monkeypatch.setattr(deps, "get_runner_redis", lambda: redis)
    bridge = BusinessSocket()
    bridge.worker = "http://worker"
    callback = AsyncMock()
    await bridge.emit("turn:events", {"events": []}, to="sid", callback=callback)
    callback.assert_not_awaited()
    record = json.loads(redis.eval.call_args.args[-1])
    assert "auth_token" not in record
    app = FastAPI()
    app.include_router(bridge.router())
    app.dependency_overrides[require_service_auth] = lambda: None
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://worker") as client:
        body = {"correlation": record["correlation"], "args": encode([{"received": True}])}
        await client.post("/api/internal/socket/ack", json=body)
        await client.post("/api/internal/socket/ack", json=body)
    callback.assert_awaited_once_with({"received": True})
    await bridge.client.aclose()


@pytest.mark.asyncio
async def test_owner_context_cleanup_keeps_identity_until_disconnect_finishes(monkeypatch):
    redis = AsyncMock()
    monkeypatch.setattr(deps, "get_runner_redis", lambda: redis)
    bridge = BusinessSocket()
    bridge.sessions["sid"] = {"user_id": "alice", "auth_token": "private"}
    identities = []
    @bridge.event
    async def disconnect(sid):
        identities.append((await bridge.get_session(sid))["user_id"])
    await bridge.cleanup("sid")
    await bridge.cleanup("sid")
    assert identities == ["alice"]
    assert not bridge.sessions
    redis.set.assert_not_awaited()
    await bridge.client.aclose()


@pytest.mark.asyncio
async def test_control_waits_for_go_execution_receipt(monkeypatch):
    redis = AsyncMock()
    redis.get.return_value = json.dumps({"instance": "go1"})
    redis.blpop.return_value = ["key", json.dumps({"ok": True, "data": True})]
    monkeypatch.setattr(deps, "get_runner_redis", lambda: redis)
    bridge = BusinessSocket()
    await bridge.enter_room("sid", "room")
    redis.blpop.assert_awaited_once()
    record = json.loads(redis.eval.call_args.args[-1])
    assert record["op"] == "join" and record["instance"] == "go1"
    redis.delete.assert_awaited_once_with(PREFIX + "reply:" + record["request_id"])
    await bridge.client.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("live", [False, True], ids=["stopped", "live-timeout"])
async def test_eviction_is_ordered_and_only_ignores_stopped_gateway(monkeypatch, live):
    redis = AsyncMock()
    redis.exists.return_value = int(live)
    async def keys(**kwargs):
        yield PREFIX + "instance:unavailable"
        yield PREFIX + "instance:live"
    redis.scan_iter = keys
    monkeypatch.setattr(deps, "get_runner_redis", lambda: redis)
    bridge = BusinessSocket()
    async def control(op, **fields):
        assert json.loads(redis.eval.call_args.args[-1])["op"] == "evict"
        if fields["instance"] == "unavailable":
            raise TimeoutError("gateway unavailable")
        return True
    monkeypatch.setattr(bridge, "control", control)
    if live:
        with pytest.raises(RuntimeError, match="control temporarily unavailable"):
            await bridge.evict_user("room", "bob", "room-id")
    else:
        await bridge.evict_user("room", "bob", "room-id")
    record = json.loads(redis.eval.call_args.args[-1])
    assert record["user_id"] == "bob"
    assert "instance" not in record
    await bridge.client.aclose()


@pytest.mark.asyncio
async def test_empty_targets_stay_empty_and_expired_callback_cannot_finish(monkeypatch):
    redis = AsyncMock()
    monkeypatch.setattr(deps, "get_runner_redis", lambda: redis)
    bridge = BusinessSocket()
    await bridge.emit("room:message", {"private": True}, to=[])
    assert json.loads(redis.eval.call_args.args[-1])["to"] == []
    loop = asyncio.get_running_loop()
    timers = []
    call_later = loop.call_later
    def capture(delay, callback, *args, **kwargs):
        if delay == 30:
            timers.append((callback, args))
            return None
        return call_later(delay, callback, *args, **kwargs)
    monkeypatch.setattr(loop, "call_later", capture)
    callback = AsyncMock()
    await bridge.emit("turn:events", {}, to="sid", callback=callback)
    assert len(bridge.callbacks) == 1
    timers[0][0](*timers[0][1])
    assert not bridge.callbacks
    callback.assert_not_awaited()
    await bridge.client.aclose()


@pytest.mark.asyncio
async def test_begin_retry_keeps_original_task_and_result(monkeypatch):
    monkeypatch.setattr(deps, "get_runner_redis", lambda: AsyncMock())
    bridge = BusinessSocket()
    bridge.sessions["sid"] = {"user_id": "alice"}
    finish = asyncio.Event()
    calls = []

    @bridge.on("chat:send")
    async def send(sid, payload):
        calls.append(payload)
        await finish.wait()
        return {"ok": True, "run_id": "original"}

    app = FastAPI()
    app.include_router(bridge.router())
    app.dependency_overrides[require_service_auth] = lambda: None
    body = {"sid": "sid", "event": "chat:send", "generation": bridge.generation, "request_id": "one", "args": encode([{"text": "hello"}])}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://worker") as client:
        first = await client.post("/api/internal/socket/begin", json=body)
        assert first.json() == {"generation": bridge.generation}
        original = bridge.jobs["one"][1]
        bridge.stopping = True
        bridge.jobs.update({f"other-{i}": ("other", original) for i in range(511)})
        repeated = await client.post("/api/internal/socket/begin", json=body)
        assert repeated.json() == {"generation": bridge.generation}
        finish.set()
        await original
        completed = await client.post("/api/internal/socket/begin", json=body)
        assert completed.json() == {"generation": bridge.generation}
        assert bridge.jobs["one"][1] is original
        result = await client.post("/api/internal/socket/result", json={"request_id": "one"})
        assert decode(result.json()) == [{"ok": True, "run_id": "original"}]
        assert calls == [{"text": "hello"}]
        assert "one" not in bridge.jobs
        new = await client.post("/api/internal/socket/begin", json={**body, "request_id": "new"})
        assert new.status_code == 503
    await bridge.client.aclose()


@pytest.mark.asyncio
async def test_subscription_controls_publish_in_order_without_waiting_for_prior_ack(monkeypatch):
    redis = AsyncMock()
    monkeypatch.setattr(deps, "get_runner_redis", lambda: redis)
    bridge = BusinessSocket()
    resolving, release_lookup, release_ack = asyncio.Event(), asyncio.Event(), asyncio.Event()
    records = {}

    async def get(_key):
        if not resolving.is_set():
            resolving.set()
            await release_lookup.wait()
        return '{"instance":"gateway"}'

    async def append(record):
        records[PREFIX + "reply:" + record["request_id"]] = record["op"]

    async def blpop(key, timeout):
        if records[key] == "runner_subscribe_batch":
            await release_ack.wait()
        return key, '{"ok":true,"data":true}'

    redis.get.side_effect = get
    redis.blpop.side_effect = blpop
    bridge.append = append
    try:
        subscribe = asyncio.create_task(bridge.control("runner_subscribe_batch", "sid"))
        await asyncio.wait_for(resolving.wait(), 1)
        unsubscribe = asyncio.create_task(bridge.control("runner_unsubscribe", "sid"))
        release_lookup.set()
        assert await asyncio.wait_for(unsubscribe, 1) is True
        assert list(records.values()) == ["runner_subscribe_batch", "runner_unsubscribe"]
        assert not subscribe.done()
        release_ack.set()
        assert await asyncio.wait_for(subscribe, 1) is True
    finally:
        release_lookup.set()
        release_ack.set()
        await bridge.client.aclose()
