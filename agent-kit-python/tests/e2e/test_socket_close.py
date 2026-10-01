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
        await stream.close()
        with pytest.raises(StopAsyncIteration):
            await pending
        closing = asyncio.create_task(client.close())
        await asyncio.sleep(0)
        assert client._sio.connected and not closing.done()
        if deliver_ack:
            release.set()
        await asyncio.wait_for(closing, timeout=2)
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
