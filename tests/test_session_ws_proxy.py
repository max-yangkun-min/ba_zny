from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import pytest
from fastapi import WebSocket, WebSocketDisconnect
from websockets.exceptions import ConnectionClosedOK

from blade_agent.server.routes._session_ws_proxy import pump_bidirectional


class Upstream:
    def __init__(self, receive=None):
        self.receive = receive or AsyncMock(side_effect=StopAsyncIteration)
        self.send = AsyncMock()

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self.receive()


async def connected_client(send):
    incoming = asyncio.Queue()
    incoming.put_nowait({"type": "websocket.connect"})
    client = WebSocket({"type": "websocket"}, incoming.get, send)
    await client.accept()
    return client, incoming


@pytest.mark.asyncio
@pytest.mark.parametrize("binary", [False, True], ids=["text", "bytes"])
async def test_forwards_both_directions_and_drains_tasks(binary):
    received = asyncio.Event()
    upstream_incoming = asyncio.Queue()
    data = b"frame" if binary else "frame"
    key = "bytes" if binary else "text"

    async def send(message):
        if message["type"] == "websocket.send":
            assert message[key] == data
            received.set()

    client, incoming = await connected_client(send)
    upstream = Upstream(upstream_incoming.get)
    incoming.put_nowait({"type": "websocket.receive", key: data})
    upstream_incoming.put_nowait(data)
    before = asyncio.all_tasks()
    task = asyncio.create_task(pump_bidirectional(client, upstream))
    await received.wait()
    incoming.put_nowait({"type": "websocket.disconnect", "code": 1000})
    await task
    upstream.send.assert_awaited_once_with(data)
    assert asyncio.all_tasks() == before


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [
    WebSocketDisconnect(1006),
    RuntimeError('Cannot call "send" once a close message has been sent.'),
    RuntimeError("Unexpected ASGI message 'websocket.send', after sending 'websocket.close' or response already completed."),
], ids=["disconnect", "starlette-close", "uvicorn-close"])
async def test_client_close_during_upstream_send_is_normal(error):
    async def send(message):
        if message["type"] == "websocket.send":
            raise error

    client, _ = await connected_client(send)
    before = asyncio.all_tasks()
    await pump_bidirectional(client, Upstream(AsyncMock(return_value="frame")))
    assert asyncio.all_tasks() == before


@pytest.mark.asyncio
@pytest.mark.parametrize("direction", ["send", "receive"])
async def test_upstream_close_is_normal(direction):
    client, incoming = await connected_client(AsyncMock())
    upstream = Upstream(asyncio.Queue().get)
    if direction == "send":
        upstream.send.side_effect = ConnectionClosedOK(None, None)
        incoming.put_nowait({"type": "websocket.receive", "text": "frame"})
    else:
        upstream.receive = AsyncMock(side_effect=ConnectionClosedOK(None, None))
    before = asyncio.all_tasks()
    await pump_bidirectional(client, upstream)
    assert asyncio.all_tasks() == before


@pytest.mark.asyncio
@pytest.mark.parametrize("direction", ["send", "receive"])
async def test_unknown_errors_propagate_after_peer_cleanup(direction):
    client, incoming = await connected_client(AsyncMock())
    upstream = Upstream(asyncio.Queue().get)
    failure = RuntimeError("unexpected application bug")
    if direction == "send":
        upstream.send.side_effect = failure
        incoming.put_nowait({"type": "websocket.receive", "text": "frame"})
    else:
        upstream.receive = AsyncMock(side_effect=failure)
    before = asyncio.all_tasks()
    with pytest.raises(RuntimeError, match="unexpected application bug"):
        await pump_bidirectional(client, upstream)
    assert asyncio.all_tasks() == before


@pytest.mark.asyncio
async def test_route_cancellation_drains_both_directions():
    started = asyncio.Event()
    finished = asyncio.Event()

    async def receive():
        started.set()
        try:
            await asyncio.Future()
        finally:
            finished.set()

    client, _ = await connected_client(AsyncMock())
    before = asyncio.all_tasks()
    task = asyncio.create_task(pump_bidirectional(client, Upstream(receive)))
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert finished.is_set()
    assert asyncio.all_tasks() == before
