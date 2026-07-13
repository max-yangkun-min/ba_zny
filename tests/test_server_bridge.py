from __future__ import annotations

import asyncio

import pytest

from blade_agent.core.events import Event
from blade_agent.host.projections import TurnProjection
from blade_agent.host.projections.builder import STREAM_DELTA_FLUSH_INTERVAL
from blade_agent.server.bridge import (
    SocketBridge,
    projection_room,
    shared_viewer_room,
    status_room,
)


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
        self.events: list[Event] = []

    def on_event(self, event: Event) -> object:
        self.events.append(event)
        return self._result

    def has_pending_deltas(self) -> bool:
        return False

    def flush_pending_deltas(self) -> list[object]:
        return []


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
async def test_socket_bridge_emits_legacy_projection_only_for_explicit_subscribers() -> None:
    sio = _FakeSocketServer()
    projection = _turn_projection("turn-1", "root", sequence=1, status="streaming")
    connected = True
    bridge = SocketBridge(
        sio,
        "session-1",
        projection_builder=_FakeProjectionBuilder(projection),
        has_projection_subscribers=lambda: connected,
    )

    bridge.on_event(Event(type="loop:turn", session_id="session-1", payload={}))
    connected = False
    bridge.on_event(Event(type="llm:response:done", session_id="session-1", payload={}))
    await asyncio.sleep(STREAM_DELTA_FLUSH_INTERVAL + 0.01)

    assert any(
        event == "turn:start" and room == projection_room("session-1")
        for event, _payload, room in sio.emitted
    )
    assert any(
        event == "turn:events" and room == "session-1"
        for event, _payload, room in sio.emitted
    )
    buffered = bridge.get_projection_event_buffer()
    assert len(buffered) == 2
    assert buffered[0][0] == "turn:start"
    assert buffered[0][1]["stream_sequence"] == 1
    assert buffered[1][1]["stream_sequence"] == 2
    assert bridge.get_projection_event_buffer(after_sequence=1) == [buffered[1]]


@pytest.mark.asyncio
async def test_socket_bridge_skips_unshared_viewer_projection() -> None:
    sio = _FakeSocketServer()
    viewer_builder = _FakeProjectionBuilder(None)
    bridge = SocketBridge(
        sio,
        "session-1",
        viewer_projection_builder=viewer_builder,
        is_session_shared=lambda _session_id: False,
    )

    bridge.on_event(Event(type="loop:turn", session_id="session-1", payload={}))
    await asyncio.sleep(0)

    assert viewer_builder.events == []


@pytest.mark.asyncio
async def test_socket_bridge_keeps_shared_viewer_projection() -> None:
    sio = _FakeSocketServer()
    projection = _turn_projection("turn-1", "root", sequence=1, status="completed")
    viewer_builder = _FakeProjectionBuilder(projection)
    bridge = SocketBridge(
        sio,
        "session-1",
        viewer_projection_builder=viewer_builder,
        is_session_shared=lambda _session_id: True,
    )

    bridge.on_event(Event(type="loop:turn", session_id="session-1", payload={}))
    await asyncio.sleep(0)

    assert [event.type for event in viewer_builder.events] == ["loop:turn"]
    assert any(room == shared_viewer_room("session-1") for _, _, room in sio.emitted)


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
    assert (
        "chat:end",
        {"status": "completed", "session_id": "session-1"},
        status_room("session-1"),
    ) in sio.emitted


@pytest.mark.asyncio
async def test_socket_bridge_cached_sharing_state_updates_without_hot_path_lookup() -> None:
    sio = _FakeSocketServer()
    lookups = 0

    def is_session_shared(_session_id: str) -> bool:
        nonlocal lookups
        lookups += 1
        return False

    bridge = SocketBridge(
        sio,
        "session-1",
        is_session_shared=is_session_shared,
        session_shared=False,
    )
    event = Event(
        type="chat:end",
        session_id="session-1",
        payload={"status": "completed"},
    )

    bridge.on_event(event)
    bridge.update_session_shared(True)
    bridge.on_event(event)
    await asyncio.sleep(0)

    assert lookups == 0
    assert (
        "chat:end",
        {"status": "completed", "session_id": "session-1"},
        shared_viewer_room("session-1"),
    ) in sio.emitted


@pytest.mark.asyncio
async def test_socket_bridge_emits_compaction_events_as_raw_events() -> None:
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
    bridge._flush_raw_events()
    await asyncio.sleep(0)

    # Main room now receives raw events via turn:events, not turn:patch
    turn_events_emissions = [
        (event, payload, room) for event, payload, room in sio.emitted if event == "turn:events"
    ]
    assert len(turn_events_emissions) == 1
    _, payload, room = turn_events_emissions[0]
    assert payload["session_id"] == "session-1"
    assert room == "session-1"
    events = payload["events"]
    assert [event["type"] for event in events] == ["compaction:start", "compaction:end"]
    assert events[0]["payload"]["compaction_id"] == "cmp-1"
    assert events[1]["payload"]["saved_ratio"] == 0.6


@pytest.mark.asyncio
async def test_socket_bridge_emits_raw_events_for_ask_user_answer() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    bridge.on_event(Event(type="loop:ask_user_answer", session_id="session-1", payload={"loop_name": "agent:child"}))
    bridge._flush_raw_events()
    await asyncio.sleep(0)

    # Main room now receives raw events via turn:events
    turn_events_emissions = [
        (event, payload, room) for event, payload, room in sio.emitted if event == "turn:events"
    ]
    assert len(turn_events_emissions) == 1
    payload = turn_events_emissions[0][1]
    assert payload["session_id"] == "session-1"
    events = payload["events"]
    assert len(events) == 1
    assert events[0]["type"] == "loop:ask_user_answer"
    assert events[0]["payload"]["loop_name"] == "agent:child"


@pytest.mark.asyncio
async def test_socket_bridge_forwards_tool_result_delta_as_raw_stream_event() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    bridge.on_event(
        Event(
            type="tool:result:delta",
            session_id="session-1",
            payload={
                "loop_name": "root",
                "tool_call_id": "call-1",
                "content": "hello",
                "stream": "stdout",
            },
        )
    )
    bridge._flush_raw_events()
    await asyncio.sleep(0)

    turn_events = [item for item in sio.emitted if item[0] == "turn:events"]
    assert len(turn_events) == 1
    assert turn_events[0][2] == "session-1"
    payload = turn_events[0][1]
    assert payload["session_id"] == "session-1"
    assert payload["events"] == [
        {
            "type": "tool:result:delta",
            "payload": {
                "loop_name": "root",
                "tool_call_id": "call-1",
                "content": "hello",
                "stream": "stdout",
            },
        }
    ]


class _CountingAgentBoardStore:
    def __init__(self, project: object = None) -> None:
        self.calls = 0
        self._project = project

    def get_by_session(self, session_id: str) -> object:
        self.calls += 1
        return self._project


def test_agent_board_file_op_skips_store_for_unrelated_events(monkeypatch) -> None:
    """非 file-op 事件（如流式文本 delta）不应触发 agent-board 归属查询。"""
    import blade_agent.server.deps as deps

    store = _CountingAgentBoardStore()
    monkeypatch.setattr(deps, "get_agent_board_store", lambda: store)
    bridge = SocketBridge(_FakeSocketServer(), "session-1")

    for event_type in ["llm:content:delta", "llm:thinking:delta", "tool:result:done"]:
        bridge._maybe_emit_agent_board_file_op(
            Event(type=event_type, session_id="session-1", payload={})
        )

    assert store.calls == 0


def test_agent_board_project_lookup_is_cached_per_session(monkeypatch) -> None:
    """file-op 事件的归属查询按 session 缓存（含 None 结果），不随 delta 次数放大。"""
    import blade_agent.server.deps as deps

    store = _CountingAgentBoardStore()
    monkeypatch.setattr(deps, "get_agent_board_store", lambda: store)
    bridge = SocketBridge(_FakeSocketServer(), "session-1")

    for _ in range(10):
        bridge._maybe_emit_agent_board_file_op(
            Event(type="llm:tool_call:created", session_id="session-1", payload={})
        )

    assert store.calls == 1
