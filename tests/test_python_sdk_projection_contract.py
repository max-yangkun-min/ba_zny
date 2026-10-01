from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

import pytest

from blade_agent.core.events import Event
from blade_agent.server.bridge import SocketBridge
from blade_agent_kit._socket import SocketClient


class _SocketRelay:
    """Minimal bidirectional relay joining the real bridge and Python SDK dispatcher.

    Only dispatches server-to-client events from rooms the SDK would actually
    join.  The Python SDK subscribes with ``event_format="raw"`` and consumes
    batched ``turn:events`` from the main room.  Typed control events such as
    ``chat:end`` remain on that room as well.
    """

    def __init__(self, session_id: str) -> None:
        self.connected = True
        self.handlers: dict[str, Callable[[Any], None]] = {}
        self.client_emits: list[tuple[str, dict[str, Any]]] = []
        self.event_format: str | None = None
        self._main_room = session_id
        self.chat_run_id = "contract-run-1"
        self.chat_sent = asyncio.Event()

    def on(self, event: str, handler: Callable[[Any], None]) -> None:
        self.handlers[event] = handler

    async def connect(self, *_args: Any, **_kwargs: Any) -> None:
        self.connected = True

    async def disconnect(self) -> None:
        self.connected = False

    async def emit(
        self,
        event: str,
        payload: dict[str, Any],
        room: str | None = None,
        callback: Callable[[dict[str, Any]], None] | None = None,
        **_kwargs: Any,
    ) -> None:
        if room is None:
            self.client_emits.append((event, payload))
            if event == "session:subscribe":
                self.event_format = payload.get("event_format")
                if callback is not None:
                    callback({"ok": True})
            elif event == "chat:send":
                # Native and runner chat sends both return the server-owned
                # run ID. The bridge's terminal event must carry that same ID.
                if callback is not None:
                    callback({"status": "accepted", "chat_run_id": self.chat_run_id})
                self.chat_sent.set()
            return
        if room == self._main_room:
            handler = self.handlers.get(event)
            if handler is not None:
                handler(payload)


@pytest.mark.asyncio
async def test_server_raw_events_match_python_sdk_contract() -> None:
    relay = _SocketRelay("session-1")
    socket_client = SocketClient("http://contract.test", token="sk-test")
    socket_client._sio = relay

    kinds: list[str] = []

    async def collect() -> None:
        async for event in socket_client.chat(
            "session-1", {"session_id": "session-1", "message": "hello"}
        ):
            kinds.append(event.kind)

    task = asyncio.create_task(collect())
    await asyncio.wait_for(relay.chat_sent.wait(), timeout=1)
    assert relay.event_format == "raw"

    bridge = SocketBridge(relay, "session-1")
    bridge.on_event(Event(type="loop:turn", session_id="session-1", payload={}))
    bridge.on_event(Event(type="llm:response:done", session_id="session-1", payload={}))
    bridge.on_event(
        Event(type="chat:end", session_id="session-1", payload={
            "status": "completed", "chat_run_id": relay.chat_run_id,
        })
    )
    await task

    assert kinds == ["loop:turn", "llm:response:done", "chat:end"]
