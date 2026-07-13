from __future__ import annotations

import asyncio

import pytest

from blade_agent.core.events import Event
from blade_agent.host.projections.builder import STREAM_DELTA_FLUSH_INTERVAL
from blade_agent.server.bridge import SocketBridge


class _FakeSocketServer:
    def __init__(self) -> None:
        self.emitted: list[tuple[str, dict[str, object], str | None]] = []

    async def emit(
        self,
        event: str,
        payload: dict[str, object],
        room: str | None = None,
    ) -> None:
        self.emitted.append((event, payload, room))


@pytest.mark.asyncio
async def test_socket_turn_events_payload_includes_session_id() -> None:
    """Main room now receives raw events via turn:events with session_id."""
    sio = _FakeSocketServer()
    bridge = SocketBridge(
        sio,
        "session-1",
        solution_id="default",
        template_id=None,
    )

    bridge.on_event(Event(type="loop:turn", session_id="session-1", payload={}))
    await asyncio.sleep(STREAM_DELTA_FLUSH_INTERVAL + 0.05)

    # Main room gets turn:events (raw event forwarding), not turn:start
    turn_events_emissions = [
        (event, payload, room) for event, payload, room in sio.emitted if event == "turn:events"
    ]
    assert len(turn_events_emissions) == 1
    payload = turn_events_emissions[0][1]
    assert payload["session_id"] == "session-1"
    assert turn_events_emissions[0][2] == "session-1"
    events = payload["events"]
    assert len(events) == 1
    assert events[0]["type"] == "loop:turn"
