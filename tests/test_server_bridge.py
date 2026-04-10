from __future__ import annotations

import asyncio

import pytest

from blade_agent.core.events import Event
from blade_agent.server.bridge import SocketBridge, shared_viewer_room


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
@pytest.mark.parametrize("event_type", ["artifact:created", "artifact:updated", "skills:changed"])
async def test_socket_bridge_forwards_artifact_events(event_type: str) -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    bridge.on_event(
        Event(
            type=event_type,
            session_id="session-1",
            payload={"file_path": "/tmp/demo.txt", "title": "demo.txt"},
        )
    )
    await asyncio.sleep(0)

    assert sio.emitted == [
        (
            event_type,
            {
                "file_path": "/tmp/demo.txt",
                "title": "demo.txt",
                "session_id": "session-1",
            },
            "session-1",
        )
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("event_type", ["bg:started", "bg:tasks_completed"])
async def test_socket_bridge_forwards_background_control_events(event_type: str) -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    bridge.on_event(
        Event(
            type=event_type,
            session_id="session-1",
            payload={"task_id": "task-1", "command": "sleep 1"},
        )
    )
    await asyncio.sleep(0)

    assert any(
        emitted_event == event_type
        and payload["session_id"] == "session-1"
        and room == "session-1"
        for emitted_event, payload, room in sio.emitted
    )


@pytest.mark.asyncio
async def test_socket_bridge_keeps_owner_only_events_out_of_shared_viewer_room() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(
        sio,
        "session-1",
        is_session_shared=lambda session_id: session_id == "session-1",
    )

    bridge.on_event(
        Event(
            type="artifact:created",
            session_id="session-1",
            payload={"file_path": "/tmp/demo.txt", "title": "demo.txt"},
        )
    )
    await asyncio.sleep(0)

    assert sio.emitted == [
        (
            "artifact:created",
            {
                "file_path": "/tmp/demo.txt",
                "title": "demo.txt",
                "session_id": "session-1",
            },
            "session-1",
        )
    ]


@pytest.mark.asyncio
async def test_socket_bridge_forwards_safe_control_events_to_shared_viewer_room() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(
        sio,
        "session-1",
        is_session_shared=lambda session_id: session_id == "session-1",
    )

    bridge.on_event(
        Event(
            type="chat:end",
            session_id="session-1",
            payload={"status": "completed"},
        )
    )
    await asyncio.sleep(0)

    assert ("chat:end", {"status": "completed", "session_id": "session-1"}, "session-1") in sio.emitted
    assert (
        "chat:end",
        {"status": "completed", "session_id": "session-1"},
        shared_viewer_room("session-1"),
    ) in sio.emitted
