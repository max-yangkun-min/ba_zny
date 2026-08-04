from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest

from blade_agent.core.events import Event
from blade_agent.server.bridge import (
    SocketBridge,
    _RAW_EVENT_FLUSH_INTERVAL,
    _RAW_SOCKET_PAYLOAD_LIMIT,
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


def test_daemon_workspace_change_does_not_start_server_watcher() -> None:
    def fail_workspace_lookup(_session_id: str) -> None:
        raise AssertionError("daemon workspace must not be watched on the server")

    bridge = SocketBridge(
        _FakeSocketServer(),
        "session-1",
        workspace_path_resolver=fail_workspace_lookup,
        workspace_watchable_resolver=lambda _session_id: False,
    )

    bridge._schedule_workspace_watcher_rebind("session-1")


@pytest.mark.asyncio
async def test_socket_bridge_tracks_background_task_lifecycle() -> None:
    started: list[str] = []
    completed: list[set[str]] = []
    bridge = SocketBridge(
        _FakeSocketServer(),
        "session-1",
        on_background_started=started.append,
        on_background_completed=completed.append,
    )

    bridge.on_event(
        Event(
            type="bg:started",
            session_id="session-1",
            payload={"task_id": "bg-1"},
        )
    )
    bridge.on_event(
        Event(
            type="bg:tasks_completed",
            session_id="session-1",
            payload={"task_ids": ["bg-1", "bg-2"]},
        )
    )
    await asyncio.sleep(0)

    assert started == ["bg-1"]
    assert completed == [{"bg-1", "bg-2"}]


@pytest.mark.asyncio
async def test_socket_bridge_emits_only_raw_turn_events() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    bridge.on_event(Event(type="loop:turn", session_id="session-1", payload={}))
    bridge.on_event(Event(type="llm:response:done", session_id="session-1", payload={}))
    await asyncio.sleep(_RAW_EVENT_FLUSH_INTERVAL + 0.01)

    assert any(
        event == "turn:events" and room == "session-1"
        for event, _payload, room in sio.emitted
    )
    assert not any(event.startswith("turn:") and event != "turn:events" for event, _, _ in sio.emitted)


@pytest.mark.asyncio
async def test_socket_bridge_does_not_forward_raw_events_to_unshared_viewer() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(
        sio,
        "session-1",
        is_session_shared=lambda _session_id: False,
    )

    bridge.on_event(Event(type="loop:turn", session_id="session-1", payload={}))
    bridge._flush_raw_events()
    await asyncio.sleep(0)

    assert not any(room == shared_viewer_room("session-1") for _, _, room in sio.emitted)


@pytest.mark.asyncio
async def test_socket_bridge_forwards_raw_events_to_shared_viewer() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(
        sio,
        "session-1",
        is_session_shared=lambda _session_id: True,
    )

    bridge.on_event(Event(type="loop:turn", session_id="session-1", payload={}))
    bridge._flush_raw_events()
    await asyncio.sleep(0)

    assert any(
        event == "turn:events" and room == shared_viewer_room("session-1")
        for event, _, room in sio.emitted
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
@pytest.mark.parametrize(
    ("event_type", "payload"),
    [
        ("chat:end", {"status": "completed"}),
        ("session:updated", {"intent": "自动标题"}),
    ],
)
async def test_socket_bridge_forwards_safe_control_events_to_shared_viewer_room(
    event_type: str,
    payload: dict[str, str],
) -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(
        sio,
        "session-1",
        is_session_shared=lambda session_id: session_id == "session-1",
    )

    bridge.on_event(
        Event(
            type=event_type,
            session_id="session-1",
            payload=payload,
        )
    )
    await asyncio.sleep(0)

    expected_payload = {**payload, "session_id": "session-1"}
    assert (event_type, expected_payload, "session-1") in sio.emitted
    assert (
        event_type,
        expected_payload,
        shared_viewer_room("session-1"),
    ) in sio.emitted


@pytest.mark.asyncio
async def test_socket_bridge_emits_final_raw_batch_before_chat_end() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    bridge.on_event(
        Event(
            type="llm:content:delta",
            session_id="session-1",
            payload={"content": "final"},
        )
    )
    bridge.on_event(
        Event(type="chat:end", session_id="session-1", payload={"status": "completed"})
    )
    await asyncio.sleep(0)

    relevant = [name for name, _, room in sio.emitted if room == "session-1"]
    assert relevant[-2:] == ["turn:events", "chat:end"]
    assert (
        "chat:end",
        {"status": "completed", "session_id": "session-1"},
        status_room("session-1"),
    ) in sio.emitted


@pytest.mark.asyncio
async def test_socket_bridge_includes_root_ask_user_pause_in_final_raw_batch() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")
    pause_tool_data = {
        "name": "builtin:AskUserQuestion",
        "tool_call_id": "ask-1",
        "arguments": {
            "questions": [
                {
                    "question": "需要哪类帮助？",
                    "options": [{"label": "基本功能", "description": "了解能力"}],
                }
            ]
        },
    }

    bridge.on_event(Event(type="loop:turn", session_id="session-1", payload={"loop_name": "root"}))
    bridge.on_event(
        Event(
            type="chat:end",
            session_id="session-1",
            payload={
                "loop_name": "root",
                "status": "paused",
                "pause_tool_data": pause_tool_data,
            },
        )
    )
    await asyncio.sleep(0)

    raw_batches = [
        payload
        for event, payload, room in sio.emitted
        if event == "turn:events" and room == "session-1"
    ]
    assert len(raw_batches) == 1
    assert [event["type"] for event in raw_batches[0]["events"]] == ["loop:turn", "chat:end"]
    assert raw_batches[0]["events"][-1]["payload"]["pause_tool_data"] == pause_tool_data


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

    bridge.update_session_shared(True)
    bridge.on_event(event)
    bridge.on_event(event)
    await asyncio.sleep(0)

    assert lookups == 0
    assert (
        "chat:end",
        {"status": "completed", "session_id": "session-1"},
        shared_viewer_room("session-1"),
    ) in sio.emitted
    assert sum(name == "chat:end" and room == "session-1" for name, _payload, room in sio.emitted) == 1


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
            "stream_sequence": 1,
        }
    ]


@pytest.mark.asyncio
async def test_socket_bridge_forwards_stream_reset_after_partial_content() -> None:
    """断流重试的 reset 必须到达前端，否则上一次的半截文本会和重试结果拼在一起。"""
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    bridge.on_event(
        Event(
            type="llm:content:delta",
            session_id="session-1",
            payload={"loop_name": "root", "content": "partial"},
        )
    )
    bridge.on_event(
        Event(
            type="llm:stream:reset",
            session_id="session-1",
            payload={"loop_name": "root"},
        )
    )
    bridge._flush_raw_events()
    await asyncio.sleep(0)

    turn_events = [item for item in sio.emitted if item[0] == "turn:events"]
    assert len(turn_events) == 1
    forwarded = [event["type"] for event in turn_events[0][1]["events"]]
    assert forwarded == ["llm:content:delta", "llm:stream:reset"]


def test_socket_bridge_stream_reset_drops_agent_board_partial_state() -> None:
    """断流重试后，Agent Board 的参数累积器不能留着上一次尝试的碎片。

    失败的尝试没有 `llm:response:done` 来清理累积器，重试的同 index 参数会拼到碎片
    后面，面板拿到的是拼接出来的非法 JSON；偏移表则会把重试的第一段预览截掉。
    """
    bridge = SocketBridge(_FakeSocketServer(), "session-1")
    bridge._agent_board_tool_call_arguments["session-1:0"] = ['{"file_path": "a.py", "cont']
    bridge._agent_board_partial_emit_at["session-1:0"] = 1.0
    bridge._agent_board_file_op_offsets["session-1:call-1:Write"] = 27
    bridge._agent_board_tool_call_arguments["other-session:0"] = ["keep me"]

    bridge.on_event(
        Event(
            type="llm:stream:reset",
            session_id="session-1",
            payload={"loop_name": "root"},
        )
    )

    assert bridge._agent_board_tool_call_arguments == {"other-session:0": ["keep me"]}
    assert bridge._agent_board_partial_emit_at == {}
    assert bridge._agent_board_file_op_offsets == {}


def _write_tool_call_event(arguments_delta: str, tool_call_id: str) -> Event:
    return Event(
        type="llm:tool_call:created",
        session_id="session-1",
        payload={
            "loop_name": "root",
            "index": 0,
            "id": tool_call_id,
            "function": {"name": "Write", "arguments": ""},
            "arguments_delta": arguments_delta,
        },
    )


def test_agent_board_partial_preview_replaces_instead_of_appending_after_reset(
    monkeypatch,
) -> None:
    """断流重试后，同一个 tool call id 的第一段预览必须是替换语义。

    前端按 session:tool_call_id:action 判断是追加还是替换（RightPanel 的 isSameOp）。
    重置清空偏移后这一段带的是完整内容，若仍标成 delta，provider 复用同一个
    tool call id 时就会把两次尝试的内容拼在一起。
    """
    import blade_agent.server.bridge as bridge_module

    monkeypatch.setattr(
        bridge_module, "_agent_board_path_ready_for_partial", lambda project, payload: True
    )
    project = SimpleNamespace(id=7, user_id="user-1", workspace_path="/tmp/project")
    bridge = SocketBridge(_FakeSocketServer(), "session-1")

    first = bridge._agent_board_file_op_payloads_from_partial(
        _write_tool_call_event('{"file_path": "a.py", "content": "attempt one', "call-1"),
        project,
    )
    assert first[0]["content_delta"] is False
    assert first[0]["content_preview"] == "attempt one"

    bridge.on_event(
        Event(type="llm:stream:reset", session_id="session-1", payload={"loop_name": "root"})
    )

    retried = bridge._agent_board_file_op_payloads_from_partial(
        _write_tool_call_event('{"file_path": "a.py", "content": "attempt two', "call-1"),
        project,
    )
    assert retried[0]["content_delta"] is False
    assert retried[0]["content_preview"] == "attempt two"


def test_agent_board_partial_preview_stays_delta_within_one_attempt(monkeypatch) -> None:
    """同一次尝试内的后续分片仍然是增量，不能退化成整段重发。"""
    import blade_agent.server.bridge as bridge_module

    monkeypatch.setattr(
        bridge_module, "_agent_board_path_ready_for_partial", lambda project, payload: True
    )
    project = SimpleNamespace(id=7, user_id="user-1", workspace_path="/tmp/project")
    bridge = SocketBridge(_FakeSocketServer(), "session-1")

    bridge._agent_board_file_op_payloads_from_partial(
        _write_tool_call_event('{"file_path": "a.py", "content": "hello', "call-1"),
        project,
    )
    bridge._agent_board_partial_emit_at.clear()
    later = bridge._agent_board_file_op_payloads_from_partial(
        _write_tool_call_event(" world", "call-1"),
        project,
    )

    assert later[0]["content_delta"] is True
    assert later[0]["content_preview"] == " world"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content",
    ["中" * 2_000_000, "\x00" * 100_000],
    ids=["multibyte", "null-bytes"],
)
async def test_socket_bridge_chunks_large_tool_result_without_oversized_messages(
    content: str,
) -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    bridge.on_event(
        Event(
            type="tool:result:done",
            session_id="session-1",
            payload={
                "loop_name": "root",
                "tool_call_id": "call-1",
                "content": content,
                "duration_ms": 42,
            },
        )
    )
    bridge._flush_raw_events()
    await asyncio.sleep(0)

    batches = [
        payload
        for event, payload, room in sio.emitted
        if event == "turn:events" and room == "session-1"
    ]
    assert len(batches) > 1
    assert all(
        len(json.dumps(payload).encode("utf-8"))
        <= _RAW_SOCKET_PAYLOAD_LIMIT
        for payload in batches
    )

    events = [event for batch in batches for event in batch["events"]]
    assert events[-1]["type"] == "tool:result:done"
    assert events[-1]["payload"]["content_from_deltas"] is True
    assert events[-1]["payload"]["content"] == ""
    assert events[0]["payload"]["content_reset"] is True
    assert "".join(
        event["payload"]["content"]
        for event in events
        if event["type"] == "tool:result:delta"
    ) == content


@pytest.mark.asyncio
async def test_active_turn_replay_joins_room_before_live_flush() -> None:
    replay_started = asyncio.Event()
    release_replay = asyncio.Event()
    timeline: list[str] = []

    class _ReplaySocketServer(_FakeSocketServer):
        async def emit(
            self,
            event: str,
            payload: dict[str, object],
            room: str | None = None,
            to: str | None = None,
        ) -> None:
            del event, payload
            if to is not None:
                timeline.append("replay")
                replay_started.set()
                await release_replay.wait()
            elif room is not None:
                timeline.append("live")

        async def leave_room(self, sid: str, room: str) -> None:
            del sid, room
            timeline.append("leave")

        async def enter_room(self, sid: str, room: str) -> None:
            del sid, room
            timeline.append("enter")

    sio = _ReplaySocketServer()
    bridge = SocketBridge(sio, "session-1")
    bridge.on_event(Event(type="loop:turn", session_id="session-1", payload={}))

    subscribe_task = asyncio.create_task(
        bridge.replay_and_subscribe("sid-1", "session-1")
    )
    await replay_started.wait()
    bridge.on_event(
        Event(
            type="llm:content:delta",
            session_id="session-1",
            payload={"content": "new"},
        )
    )
    bridge._flush_raw_events()
    release_replay.set()
    await subscribe_task
    await asyncio.sleep(0)

    assert timeline == ["leave", "live", "replay", "enter", "live"]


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


def _event(event_type: str, **payload) -> Event:
    return Event(type=event_type, session_id="session-1", payload=payload)


def test_bridge_accepts_chat_end_for_each_run() -> None:
    """A reused bridge must not swallow the second run's terminal event.

    Background completions wake a session by starting another run on the same
    handler. The old one-way `chat_ended` latch dropped that run's `chat:end`,
    leaving the UI stuck on "running" forever.
    """
    bridge = SocketBridge(_FakeSocketServer(), "session-1")

    assert bridge._already_ended(_event("chat:end", chat_run_id="run-1")) is False
    bridge._mark_chat_ended(_event("chat:end", chat_run_id="run-1"))
    assert bridge._already_ended(_event("chat:end", chat_run_id="run-1")) is True

    # Second run on the same bridge.
    assert bridge._already_ended(_event("chat:end", chat_run_id="run-2")) is False
    bridge._mark_chat_ended(_event("chat:end", chat_run_id="run-2"))
    assert bridge._already_ended(_event("chat:end", chat_run_id="run-2")) is True


def test_bridge_reopens_the_gate_on_chat_start() -> None:
    bridge = SocketBridge(_FakeSocketServer(), "session-1")
    bridge._mark_chat_ended(_event("chat:end", chat_run_id="run-1"))
    assert bridge.chat_ended is True

    bridge._reset_chat_end_guard()

    assert bridge.chat_ended is False


def test_bridge_keeps_single_shot_guard_without_run_id() -> None:
    """Events with no run id keep the old behaviour, not unbounded forwarding."""
    bridge = SocketBridge(_FakeSocketServer(), "session-1")

    assert bridge._already_ended(_event("chat:end")) is False
    bridge._mark_chat_ended(_event("chat:end"))
    assert bridge._already_ended(_event("chat:end")) is True
