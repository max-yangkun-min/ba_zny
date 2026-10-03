"""Real local Socket.IO ACK/close ordering; no account, model or Docker service."""
from __future__ import annotations

import asyncio

from aiohttp import web
import pytest
import socketio

from blade_agent_kit import _socket
from blade_agent_kit._socket import SocketClient


@pytest.mark.e2e
@pytest.mark.asyncio
@pytest.mark.parametrize("deliver_ack", [True, False], ids=["delayed-ack", "lost-ack"])
async def test_real_socket_close_waits_for_run_ack_or_reports_unknown_stop(monkeypatch, caplog, deliver_ack):
    monkeypatch.setattr(_socket, "_ACK_TIMEOUT_SECONDS", 0.2)
    server = socketio.AsyncServer(async_mode="aiohttp")
    app = web.Application()
    server.attach(app)
    received, release, disconnected = asyncio.Event(), asyncio.Event(), asyncio.Event()
    order = []

    @server.on("session:subscribe")
    async def subscribe(_sid, _payload):
        return {"ok": True}

    @server.on("chat:send")
    async def send(_sid, _payload):
        received.set()
        await release.wait()
        return {"status": "accepted", "chat_run_id": "actual-run-id"}

    @server.on("chat:stop")
    async def stop(_sid, payload):
        order.append(("stop", payload))
        return {"status": "stopped"}

    @server.on("disconnect")
    async def disconnect(_sid, _reason):
        order.append(("disconnect", {}))
        disconnected.set()

    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]
    client = SocketClient(f"http://127.0.0.1:{port}", token="local-test-token")
    stream = client.chat("s1", {"session_id": "s1", "message": "task"})
    pending = asyncio.create_task(anext(stream))
    try:
        await asyncio.wait_for(received.wait(), timeout=2)
        stream_closing = asyncio.create_task(stream.close())
        closing = asyncio.create_task(client.close())
        await asyncio.sleep(0)
        assert client._sio.connected and not closing.done()
        if deliver_ack:
            release.set()
        await asyncio.wait_for(closing, timeout=2)
        await stream_closing
        with pytest.raises(StopAsyncIteration):
            await pending
        await asyncio.wait_for(disconnected.wait(), timeout=1)
        if deliver_ack:
            assert order == [
                ("stop", {"session_id": "s1", "chat_run_id": "actual-run-id"}),
                ("disconnect", {}),
            ]
        else:
            assert order == [("disconnect", {})]
            assert "unconfirmed" in caplog.text
    finally:
        release.set()
        await client.close()
        await asyncio.gather(pending, return_exceptions=True)
        await server.shutdown()
        await runner.cleanup()


@pytest.mark.e2e
@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["accepted", "rejected", "malformed", "mismatched", "lost", "disconnect"])
async def test_real_targeted_stop_ack_precedes_unsubscribe_and_preserves_uncertainty(monkeypatch, caplog, outcome):
    monkeypatch.setattr(_socket, "_ACK_TIMEOUT_SECONDS", 0.15)
    server = socketio.AsyncServer(async_mode="aiohttp")
    app = web.Application()
    server.attach(app)
    seen, release = asyncio.Event(), asyncio.Event()
    order = []

    @server.on("session:subscribe")
    async def subscribe(_sid, _payload):
        return {"ok": True}

    @server.on("chat:send")
    async def send(_sid, _payload):
        return {"status": "accepted", "chat_run_id": "mine"}

    @server.on("chat:stop")
    async def stop(sid, payload):
        assert payload == {"session_id": "s1", "chat_run_id": "mine"}
        order.append("stop")
        seen.set()
        await release.wait()
        if outcome == "disconnect":
            await server.disconnect(sid)
            return
        order.append("stop-ack")
        if outcome == "rejected":
            return {"status": "error", "message": "owner unavailable"}
        if outcome == "malformed":
            return {}
        if outcome == "mismatched":
            return {"status": "stopping", "chat_run_id": "other"}
        return {"status": "stopping", "chat_run_id": "mine"}

    @server.on("session:unsubscribe")
    async def unsubscribe(_sid, _payload):
        order.append("unsubscribe")

    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    client = SocketClient(f"http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}", token="fixture")
    stream = client.chat("s1", {"session_id": "s1", "message": "work"})
    try:
        await stream.__aenter__()
        closing = asyncio.create_task(client.close())
        await asyncio.wait_for(seen.wait(), timeout=1)
        assert not closing.done() and client._sio.connected
        assert order == ["stop"]
        if outcome != "lost":
            release.set()
        await asyncio.wait_for(closing, timeout=1)
        assert order.count("stop") == 1
        if outcome == "accepted":
            assert "unconfirmed" not in caplog.text
        else:
            assert "unconfirmed" in caplog.text
        if "unsubscribe" in order and "stop-ack" in order:
            assert order.index("stop-ack") < order.index("unsubscribe")
    finally:
        release.set()
        await client.close()
        await server.shutdown()
        await runner.cleanup()


@pytest.mark.e2e
@pytest.mark.asyncio
async def test_real_shared_closes_wait_for_both_targeted_stop_acks(monkeypatch):
    monkeypatch.setattr(_socket, "_ACK_TIMEOUT_SECONDS", 1)
    server = socketio.AsyncServer(async_mode="aiohttp")
    app = web.Application()
    server.attach(app)
    gates = {run: asyncio.Event() for run in ["one", "two"]}
    received = asyncio.Queue()
    order = []

    @server.on("session:subscribe")
    async def subscribe(_sid, _payload):
        return {"ok": True}

    @server.on("chat:send")
    async def send(_sid, payload):
        return {"status": "accepted", "chat_run_id": payload["message"]}

    @server.on("chat:stop")
    async def stop(_sid, payload):
        run = payload["chat_run_id"]
        received.put_nowait(run)
        await gates[run].wait()
        order.append(run)
        return {"status": "stopping", "chat_run_id": run}

    @server.on("session:unsubscribe")
    async def unsubscribe(_sid, _payload):
        order.append("unsubscribe")

    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    client = SocketClient(f"http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}", token="fixture")
    first = client.chat("s1", {"session_id": "s1", "message": "one"})
    second = client.chat("s1", {"session_id": "s1", "message": "two"})
    try:
        await first.__aenter__()
        await second.__aenter__()
        first_close = asyncio.create_task(first.close())
        first_close_again = asyncio.create_task(first.close())
        closing = asyncio.create_task(client.close())
        assert {await asyncio.wait_for(received.get(), 1) for _ in range(2)} == {"one", "two"}
        gates["one"].set()
        await first_close
        await first_close_again
        assert order == ["one"] and not closing.done()
        gates["two"].set()
        await asyncio.wait_for(closing, 1)
        assert order[:2] == ["one", "two"]
        assert received.empty()
    finally:
        for gate in gates.values():
            gate.set()
        await client.close()
        await server.shutdown()
        await runner.cleanup()
