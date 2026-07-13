from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

import pytest

from blade_agent.core.events import Event
from blade_agent.host.projections import TurnProjection
from blade_agent.server.bridge import SocketBridge, projection_room
from blade_agent_kit._socket import SocketClient


class _ProjectionBuilder:
    def on_event(self, event: Event) -> TurnProjection | None:
        if event.type == "loop:turn":
            status = "streaming"
        elif event.type == "llm:response:done":
            status = "completed"
        else:
            return None
        return TurnProjection(
            id="turn-1",
            sequence=1,
            turn_id="turn-1",
            loop_id="root",
            role="assistant",
            status=status,
            blocks=[],
            tool_calls=[],
        )

    def has_pending_deltas(self) -> bool:
        return False

    def flush_pending_deltas(self) -> list[object]:
        return []


class _SocketRelay:
    """Minimal bidirectional relay joining the real bridge and Python SDK dispatcher.

    Only dispatches server-to-client events from rooms the SDK would actually
    join.  The Python SDK subscribes with ``event_format="projection"`` so it
    is placed in the **projection room** (``session_id:projection``) and the
    main room (``session_id``).  Raw ``turn:events`` are emitted to the main
    room; projection ``turn:start/patch/end`` are emitted to the projection
    room.  To match production behaviour we only forward projection-room and
    main-room ``chat:end``/``system:error`` events to the SDK handler.
    """

    def __init__(self, session_id: str) -> None:
        self.connected = True
        self.handlers: dict[str, Callable[[Any], None]] = {}
        self.client_emits: list[tuple[str, dict[str, Any]]] = []
        self.event_format: str | None = None
        self._projection_room = projection_room(session_id)
        self._main_room = session_id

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
        **_kwargs: Any,
    ) -> None:
        if room is None:
            self.client_emits.append((event, payload))
            if event == "session:subscribe":
                self.event_format = payload.get("event_format")
            return
        if room == self._projection_room or event in ("chat:end", "system:error"):
            handler = self.handlers.get(event)
            if handler is not None:
                handler(payload)


@pytest.mark.asyncio
async def test_server_projection_events_match_python_sdk_contract() -> None:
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
    await asyncio.sleep(0)
    assert relay.event_format == "projection"

    bridge = SocketBridge(
        relay,
        "session-1",
        projection_builder=_ProjectionBuilder(),
        has_projection_subscribers=lambda: relay.event_format == "projection",
    )
    bridge.on_event(Event(type="loop:turn", session_id="session-1", payload={}))
    bridge.on_event(Event(type="llm:response:done", session_id="session-1", payload={}))
    bridge.on_event(
        Event(type="chat:end", session_id="session-1", payload={"status": "completed"})
    )
    await task

    assert kinds == ["turn:start", "turn:end", "chat:end"]
