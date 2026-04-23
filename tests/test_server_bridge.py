from __future__ import annotations

import asyncio

import pytest

from blade_agent.core.events import Event
from blade_agent.host.projections import TurnProjection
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


class _FakeProjectionBuilder:
    def __init__(self, result: object) -> None:
        self._result = result

    def on_event(self, event: Event) -> object:
        return self._result


def _turn_projection(turn_id: str, loop_id: str, *, sequence: int, status: str) -> TurnProjection:
    return TurnProjection(
        id=turn_id,
        sequence=sequence,
        turn_id=turn_id,
        loop_id=loop_id,
        role="assistant",
        status=status,
        blocks=[],
        tool_calls=[],
    )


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


@pytest.mark.asyncio
async def test_socket_bridge_emits_compaction_events_as_turn_patches() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    bridge.on_event(
        Event(
            type="compaction:start",
            session_id="session-1",
            payload={
                "loop_name": "root",
                "compaction_id": "cmp-1",
                "tokens_before": 100,
                "trigger": "auto",
            },
        )
    )
    bridge.on_event(
        Event(
            type="compaction:end",
            session_id="session-1",
            payload={
                "loop_name": "root",
                "compaction_id": "cmp-1",
                "tokens_before": 100,
                "tokens_after": 40,
                "saved_ratio": 0.6,
                "archived_count": 2,
                "trigger": "auto",
            },
        )
    )
    await asyncio.sleep(0)

    assert [event for event, _, _ in sio.emitted] == ["turn:patch", "turn:patch"]
    start_payload = sio.emitted[0][1]
    end_payload = sio.emitted[1][1]
    assert start_payload["data"]["turn"]["kind"] == "compaction"
    assert start_payload["data"]["turn"]["status"] == "streaming"
    assert end_payload["data"]["turn"]["status"] == "completed"
    assert end_payload["data"]["turn"]["saved_ratio"] == 0.6


@pytest.mark.asyncio
async def test_socket_bridge_emits_projection_lists() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(
        sio,
        "session-1",
        projection_builder=_FakeProjectionBuilder(
            [
                _turn_projection("child-turn", "agent:child", sequence=1, status="completed"),
                _turn_projection("root-turn", "root", sequence=2, status="completed"),
            ]
        ),
    )

    bridge.on_event(Event(type="loop:ask_user_answer", session_id="session-1", payload={"loop_name": "agent:child"}))
    await asyncio.sleep(0)

    assert [event for event, _, _ in sio.emitted] == ["turn:end", "turn:end"]
    assert sio.emitted[0][1]["loop_id"] == "agent:child"
    assert sio.emitted[1][1]["loop_id"] == "root"
