from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from types import SimpleNamespace
from unittest import mock

import pytest

from blade_agent.core.events import Event
from blade_agent.server import bridge as bridge_module
from blade_agent.server.bridge import (
    SocketBridge,
    _RAW_EVENT_FLUSH_INTERVAL,
    _RAW_SOCKET_PAYLOAD_LIMIT,
    shared_viewer_room,
    status_room,
    token_room,
)


class _FakeSocketServer:
    def __init__(self) -> None:
        self.emitted: list[tuple[str, dict[str, object], str | None]] = []
        self.manager = SimpleNamespace(is_connected=lambda *_args: True)

    async def is_connected(self, sid, namespace=None):
        return self.manager.is_connected(sid, namespace or "/")

    async def emit(
        self,
        event: str,
        payload: dict[str, object],
        room: str | None = None,
    ) -> None:
        self.emitted.append((event, payload, room))


async def _wait_until(predicate: Callable[[], bool], *, timeout: float = 1.0) -> None:
    """Wait for background socket tasks without assuming one loop turn."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while not predicate():
        if loop.time() >= deadline:
            raise AssertionError("timed out waiting for socket emission")
        await asyncio.sleep(0)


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
async def test_socket_bridge_context_event_keeps_display_metadata_and_model_content() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    bridge.on_event(
        Event(
            type="context:entry",
            session_id="session-1",
            payload={
                "loop_name": "root",
                "entry": {
                    "kind": "context",
                    "loop_name": "root",
                    "source": {"kind": "runtime-context", "key": "session-runtime"},
                    "message": {"role": "user", "content": "model-only snapshot"},
                    "data": {
                        "contribution_name": "runtime-context",
                        "order": 300,
                        "action": "published",
                        "revision": "sha256:runtime",
                        "display": {"title": "当前工作环境", "sources": []},
                    },
                    "id": "context-1",
                },
            },
        )
    )
    bridge._flush_raw_events()
    await asyncio.sleep(0)

    payload = next(payload for event, payload, _room in sio.emitted if event == "turn:events")
    raw_entry = payload["events"][0]["payload"]["entry"]
    assert raw_entry["data"]["display"]["title"] == "当前工作环境"
    assert raw_entry["message"] == {
        "role": "user",
        "content": "model-only snapshot",
    }


@pytest.mark.asyncio
async def test_socket_bridge_sanitizes_direct_context_event_payload() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    bridge.on_event(
        Event(
            type="context:entry",
            session_id="session-1",
            payload={
                "loop_name": "root",
                "entry": {
                    "id": "context-direct",
                    "kind": "context",
                    "source": {
                        "kind": "runtime-context",
                        "form": "snapshot",
                        "key": "session-runtime",
                        "data": {"provider_secret": "do-not-forward"},
                    },
                    "message": {
                        "role": "user",
                        "content": "model-only context",
                    },
                    "data": {
                        "contribution_name": "runtime-context",
                        "order": 300,
                        "action": "published",
                        "revision": "sha256:runtime",
                        "display": {"title": "当前工作环境", "sources": []},
                        "internal": "do-not-forward",
                    },
                },
            },
        )
    )
    bridge._flush_raw_events()
    await asyncio.sleep(0)

    payload = next(
        payload for event, payload, _room in sio.emitted if event == "turn:events"
    )
    raw_entry = payload["events"][0]["payload"]["entry"]
    assert raw_entry["data"]["display"]["title"] == "当前工作环境"
    assert raw_entry["message"] == {
        "role": "user",
        "content": "model-only context",
    }
    assert "data" not in raw_entry["source"]
    assert "internal" not in raw_entry["data"]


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
async def test_socket_bridge_redacts_context_content_for_shared_viewer() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(
        sio,
        "session-1",
        is_session_shared=lambda _session_id: True,
    )

    bridge.on_event(
        Event(
            type="context:entry",
            session_id="session-1",
            payload={
                "loop_name": "root",
                "entry": {
                    "kind": "context",
                    "loop_name": "root",
                    "source": {"kind": "skill-catalog", "key": "available-skills"},
                    "message": {
                        "role": "user",
                        "content": "<available_skills>private-skill</available_skills>",
                    },
                    "data": {
                        "contribution_name": "skill-catalog",
                        "order": 200,
                        "action": "published",
                        "revision": "sha256:skills",
                        "display": {"title": "可用能力", "sources": []},
                    },
                    "id": "context-1",
                },
            },
        )
    )
    bridge._flush_raw_events()
    await asyncio.sleep(0)

    owner_batch = next(
        payload
        for event, payload, room in sio.emitted
        if event == "turn:events" and room == "session-1"
    )
    viewer_batch = next(
        payload
        for event, payload, room in sio.emitted
        if event == "turn:events" and room == shared_viewer_room("session-1")
    )
    assert owner_batch["events"][0]["payload"]["entry"]["message"][
        "content"
    ].startswith("<available_skills>")
    assert "message" not in viewer_batch["events"][0]["payload"]["entry"]


@pytest.mark.asyncio
async def test_socket_bridge_redacts_context_content_for_viewer_replay() -> None:
    class ReplaySocket(_FakeSocketServer):
        async def emit(
            self,
            event: str,
            payload: dict[str, object],
            room: str | None = None,
            to: str | None = None,
        ) -> None:
            self.emitted.append((event, payload, to or room))

        async def leave_room(self, _sid: str, _room: str) -> None:
            return None

        async def enter_room(self, _sid: str, _room: str) -> None:
            return None

    sio = ReplaySocket()
    bridge = SocketBridge(sio, "session-1", session_shared=True)
    bridge.on_event(
        Event(
            type="context:entry",
            session_id="session-1",
            payload={
                "loop_name": "root",
                "entry": {
                    "kind": "context",
                    "loop_name": "root",
                    "source": {"kind": "skill-catalog", "key": "available-skills"},
                    "message": {"role": "user", "content": "private-skill"},
                    "data": {
                        "contribution_name": "skill-catalog",
                        "order": 200,
                        "action": "published",
                        "revision": "sha256:skills",
                        "display": {"title": "可用能力", "sources": []},
                    },
                    "id": "context-1",
                },
            },
        )
    )

    await bridge.replay_and_subscribe(
        "viewer-sid",
        shared_viewer_room("session-1"),
    )

    replay = next(
        payload
        for event, payload, target in sio.emitted
        if event == "turn:events" and target == "viewer-sid"
    )
    assert "message" not in replay["events"][0]["payload"]["entry"]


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
    expected_payload = {**payload, "session_id": "session-1"}
    await _wait_until(
        lambda: (
            (event_type, expected_payload, "session-1") in sio.emitted
            and (
                event_type,
                expected_payload,
                shared_viewer_room("session-1"),
            )
            in sio.emitted
        )
    )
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
    await _wait_until(
        lambda: (
            "chat:end",
            {"status": "completed", "session_id": "session-1"},
            "session-1",
        )
        in sio.emitted
    )

    relevant = [name for name, _, room in sio.emitted if room == "session-1"]
    assert relevant[-2:] == ["turn:events", "chat:end"]
    assert (
        "chat:end",
        {"status": "completed", "session_id": "session-1"},
        status_room("session-1"),
    ) in sio.emitted


@pytest.mark.asyncio
async def test_socket_bridge_waits_for_durable_index_invalidation_before_chat_end(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The completion boundary must follow the persisted file invalidation."""
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")
    invalidation_started = asyncio.Event()
    release_invalidation = asyncio.Event()

    async def persist_invalidation(_session_id: str) -> None:
        invalidation_started.set()
        await release_invalidation.wait()

    monkeypatch.setattr(
        "blade_agent.server.search_index_runtime.schedule_search_index_rebuild",
        persist_invalidation,
    )

    bridge.on_event(
        Event(type="chat:end", session_id="session-1", payload={"status": "completed"})
    )
    await asyncio.wait_for(invalidation_started.wait(), timeout=1)
    assert not any(event == "chat:end" for event, _payload, _room in sio.emitted)

    release_invalidation.set()
    for _ in range(100):
        if any(event == "chat:end" for event, _payload, _room in sio.emitted):
            break
        await asyncio.sleep(0)
    else:
        pytest.fail("chat:end was not emitted after durable invalidation completed")


@pytest.mark.asyncio
async def test_socket_bridge_orders_next_run_after_delayed_chat_end(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A slow durable marker must not let a new run/bridge overtake its terminal."""

    class OrderedSocketServer(_FakeSocketServer):
        async def emit(
            self,
            event: str,
            payload: dict[str, object],
            room: str | None = None,
        ) -> None:
            self.emitted.append((event, payload, room))

    sio = OrderedSocketServer()
    bridge = SocketBridge(sio, "session-1", session_shared=True)
    invalidation_started = asyncio.Event()
    release_invalidation = asyncio.Event()

    async def persist_invalidation(_session_id: str) -> None:
        invalidation_started.set()
        await release_invalidation.wait()

    monkeypatch.setattr(
        "blade_agent.server.search_index_runtime.schedule_search_index_rebuild",
        persist_invalidation,
    )

    bridge.on_event(
        Event(
            type="chat:end",
            session_id="session-1",
            payload={"status": "completed", "chat_run_id": "run-1"},
        )
    )
    await asyncio.wait_for(invalidation_started.wait(), timeout=1)

    # Production creates one SocketBridge per run.  The second bridge must
    # still join the first bridge's per-session FIFO while its terminal task is
    # waiting on the durable marker.
    next_bridge = SocketBridge(sio, "session-1", session_shared=True)
    next_bridge.on_event(
        Event(
            type="chat:start",
            session_id="session-1",
            payload={"chat_run_id": "run-2"},
        )
    )
    next_bridge.on_event(
        Event(
            type="llm:content:delta",
            session_id="session-1",
            payload={"chat_run_id": "run-2", "content": "next"},
        )
    )
    # Force the delta into the shared FIFO while the terminal task is still
    # waiting.  This mirrors a subsequent run beginning before persistence of
    # the prior run's invalidation has completed.
    next_bridge._flush_raw_events()
    await asyncio.sleep(0)
    assert not any(event == "chat:end" for event, _payload, _room in sio.emitted)

    release_invalidation.set()
    tail = next_bridge._ordered_emit_tail
    if tail is not None:
        await tail
    await _wait_until(
        lambda: any(
            event == "turn:events" and room == "session-1"
            for event, _payload, room in sio.emitted
        )
    )

    token_events = [
        (event, payload)
        for event, payload, room in sio.emitted
        if room == token_room("session-1")
    ]
    assert token_events and token_events[0][0] == "turn:events"
    assert any(
        raw.get("type") == "llm:content:delta"
        and raw.get("payload", {}).get("content") == "next"
        for raw in token_events[0][1]["events"]
    )
    terminal_global_index = next(
        index
        for index, (event, payload, room) in enumerate(sio.emitted)
        if event == "chat:end"
        and room == "session-1"
        and payload.get("chat_run_id") == "run-1"
    )
    start_global_index = next(
        index
        for index, (event, payload, room) in enumerate(sio.emitted)
        if event == "chat:start"
        and room == "session-1"
        and payload.get("chat_run_id") == "run-2"
    )
    delta_global_index = next(
        index
        for index, (event, payload, room) in enumerate(sio.emitted)
        if event == "turn:events"
        and room == token_room("session-1")
        and any(
            raw.get("type") == "llm:content:delta"
            and raw.get("payload", {}).get("content") == "next"
            for raw in payload["events"]
        )
    )
    assert terminal_global_index < start_global_index < delta_global_index

    for room in (shared_viewer_room("session-1"), status_room("session-1")):
        room_events = [
            event
            for event, payload, emitted_room in sio.emitted
            if emitted_room == room
        ]
        # Viewer/status rooms receive the typed terminal and start in the same
        # FIFO even though the raw delta is owner-room-only for this test.
        assert room_events.index("chat:end") < room_events.index("chat:start")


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

    bridge.on_event(
        Event(type="loop:turn", session_id="session-1", payload={"loop_name": "root"})
    )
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
    await _wait_until(
        lambda: any(
            event == "chat:end" and room == "session-1"
            for event, _payload, room in sio.emitted
        )
    )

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
    await _wait_until(
        lambda: any(
            event == "chat:end" and room == shared_viewer_room("session-1")
            for event, _payload, room in sio.emitted
        )
    )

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

    bridge.on_event(
        Event(
            type="loop:ask_user_answer",
            session_id="session-1",
            payload={"loop_name": "agent:child"},
        )
    )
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
    assert turn_events[0][2] == token_room("session-1")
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
    assert len(turn_events) == 2
    forwarded = [
        event["type"]
        for _name, payload, _room in turn_events
        for event in payload["events"]
    ]
    assert forwarded == ["llm:content:delta", "llm:stream:reset"]
    assert turn_events[0][2] == token_room("session-1")
    assert turn_events[1][2] == "session-1"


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
        type="llm:tool_call:arguments:delta",
        session_id="session-1",
        payload={
            "loop_name": "root",
            "index": 0,
            "id": tool_call_id,
            "function": {"name": "Write", "arguments": ""},
            "arguments_delta": arguments_delta,
        },
    )


@pytest.mark.asyncio
async def test_first_subscription_replays_tool_call_events_in_wire_order() -> None:
    class _ReplaySocketServer(_FakeSocketServer):
        async def emit(
            self,
            event: str,
            payload: dict[str, object],
            room: str | None = None,
            to: str | None = None,
        ) -> None:
            self.emitted.append((event, payload, to or room))

        async def leave_room(self, sid: str, room: str) -> None:
            pass

        async def enter_room(self, sid: str, room: str) -> None:
            pass

    sio = _ReplaySocketServer()
    bridge = SocketBridge(sio, "session-1")
    for event_type, payload in [
        ("loop:turn", {"loop_name": "root"}),
        (
            "llm:tool_call:created",
            {
                "loop_name": "root",
                "index": 0,
                "id": "call-1",
                "function": {"name": "Write", "arguments": ""},
            },
        ),
        (
            "llm:tool_call:arguments:delta",
            {
                "loop_name": "root",
                "index": 0,
                "id": "call-1",
                "function": {"name": "Write"},
                "arguments_delta": "{}",
            },
        ),
        (
            "llm:response:done",
            {
                "loop_name": "root",
                "tool_calls": [
                    {
                        "id": "call-1",
                        "function": {"name": "Write", "arguments": "{}"},
                    }
                ],
            },
        ),
    ]:
        bridge.on_event(Event(type=event_type, session_id="session-1", payload=payload))

    buffered = bridge.get_event_buffer()
    assert bridge._is_token_overlay_event(buffered[1]) is False
    assert bridge._is_token_overlay_event(buffered[2]) is True
    await bridge.replay_and_subscribe("sid-1", "session-1")

    replayed = [
        raw_event
        for event, batch, target in sio.emitted
        if event == "turn:events" and target == "sid-1"
        for raw_event in batch["events"]
    ]
    assert [item["type"] for item in replayed] == [
        "loop:turn",
        "llm:tool_call:created",
        "llm:tool_call:arguments:delta",
        "llm:response:done",
    ]
    assert [item["stream_sequence"] for item in replayed] == [1, 2, 3, 4]
    assert all(
        batch["replayed"] is True
        for event, batch, target in sio.emitted
        if event == "turn:events" and target == "sid-1"
    )

    await bridge.replay_and_subscribe(
        "sid-without-tokens", "session-1", stream_tokens=False
    )
    semantic_replay = [
        raw_event
        for event, batch, target in sio.emitted
        if event == "turn:events" and target == "sid-without-tokens"
        for raw_event in batch["events"]
    ]
    assert [item["type"] for item in semantic_replay] == [
        "loop:turn",
        "llm:tool_call:created",
        "llm:response:done",
    ]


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
        Event(
            type="llm:stream:reset",
            session_id="session-1",
            payload={"loop_name": "root"},
        )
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
    assert all(
        event["payload"].get("content_from_done") is True
        for event in events
        if event["type"] == "tool:result:delta"
    )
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

    assert timeline == ["leave", "leave", "live", "replay", "enter", "enter", "live"]


@pytest.mark.asyncio
async def test_socket_bridge_routes_token_deltas_to_overlay_and_response_to_base() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    bridge.on_event(
        Event(
            type="llm:content:delta",
            session_id="session-1",
            payload={"loop_name": "root", "content": "hello"},
        )
    )
    bridge.on_event(
        Event(
            type="llm:response:done",
            session_id="session-1",
            payload={"loop_name": "root", "content": "hello", "tool_calls": []},
        )
    )
    bridge._flush_raw_events()
    await asyncio.sleep(0)

    routed = [
        (payload["events"][0]["type"], room)
        for event, payload, room in sio.emitted
        if event == "turn:events"
    ]
    assert routed == [
        ("llm:content:delta", token_room("session-1")),
        ("llm:response:done", "session-1"),
    ]


@pytest.mark.asyncio
async def test_socket_bridge_completes_interrupted_partial_content_on_base_room() -> None:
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
            type="chat:end",
            session_id="session-1",
            payload={"loop_name": "root", "status": "interrupted"},
        )
    )
    await _wait_until(
        lambda: any(
            event == "chat:end" and room == "session-1"
            for event, _payload, room in sio.emitted
        )
    )

    base_events = [
        raw_event
        for event, payload, room in sio.emitted
        if event == "turn:events" and room == "session-1"
        for raw_event in payload["events"]
    ]
    assert [event["type"] for event in base_events] == [
        "llm:content:complete",
        "chat:end",
    ]
    assert base_events[0]["payload"]["content"] == "partial"


@pytest.mark.asyncio
async def test_socket_bridge_resets_completion_tracking_for_each_llm_turn() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    bridge.on_event(
        Event(type="loop:turn", session_id="session-1", payload={"loop_name": "root"})
    )
    bridge.on_event(
        Event(
            type="llm:response:done",
            session_id="session-1",
            payload={
                "loop_name": "root",
                "content": "",
                "tool_calls": [
                    {"id": "call-1", "function": {"name": "Read", "arguments": "{}"}}
                ],
            },
        )
    )
    bridge.on_event(
        Event(type="loop:turn", session_id="session-1", payload={"loop_name": "root"})
    )
    bridge.on_event(
        Event(
            type="llm:content:delta",
            session_id="session-1",
            payload={"loop_name": "root", "content": "later partial"},
        )
    )
    bridge.on_event(
        Event(
            type="chat:end",
            session_id="session-1",
            payload={"loop_name": "root", "status": "interrupted"},
        )
    )
    await _wait_until(
        lambda: any(
            raw_event["type"] == "llm:content:complete"
            for event, payload, room in sio.emitted
            if event == "turn:events" and room == "session-1"
            for raw_event in payload["events"]
        )
    )

    completions = [
        raw_event
        for event, payload, room in sio.emitted
        if event == "turn:events" and room == "session-1"
        for raw_event in payload["events"]
        if raw_event["type"] == "llm:content:complete"
    ]
    assert [event["payload"]["content"] for event in completions] == ["later partial"]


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


def test_daemon_agent_board_file_op_skips_local_preview(monkeypatch) -> None:
    import blade_agent.server.deps as deps

    store = _CountingAgentBoardStore(project=object())
    monkeypatch.setattr(deps, "get_agent_board_store", lambda: store)
    bridge = SocketBridge(
        _FakeSocketServer(),
        "session-1",
        workspace_watchable_resolver=lambda _session_id: False,
    )

    bridge._maybe_emit_agent_board_file_op(
        Event(type="llm:tool_call:created", session_id="session-1", payload={})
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


def _delta_events(count: int, *, text: str = "文字片段abc") -> list[dict[str, object]]:
    return [
        {
            "type": "llm:content:delta",
            "payload": {"loop_name": "main", "content": text},
            "stream_sequence": index,
        }
        for index in range(count)
    ]


def test_raw_event_frames_keep_frames_under_limit_with_accurate_sizes() -> None:
    bridge = SocketBridge(_FakeSocketServer(), "session-1")
    events = _delta_events(8000)

    frames = bridge._raw_event_frames(events)

    assert len(frames) > 1
    for payload, size in frames:
        encoded = len(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
        # 报告给 metric 的大小必须就是这一帧真实的序列化体积
        assert size == encoded
        assert size <= _RAW_SOCKET_PAYLOAD_LIMIT
    # 分帧不得丢事件、不得重排
    assert [event for payload, _ in frames for event in payload["events"]] == events


def test_raw_event_frames_give_an_oversized_event_its_own_frame() -> None:
    """单个事件本身就超限时必须独占一帧，而不是被丢弃或与他人合并。"""
    bridge = SocketBridge(_FakeSocketServer(), "session-1")
    huge = {
        "type": "tool:result:delta",
        "payload": {"content": "x" * (_RAW_SOCKET_PAYLOAD_LIMIT + 1000)},
    }
    events = [*_delta_events(2), huge, *_delta_events(2)]

    frames = bridge._raw_event_frames(events)

    assert [event for payload, _ in frames for event in payload["events"]] == events
    huge_frames = [payload for payload, _ in frames if huge in payload["events"]]
    assert len(huge_frames) == 1
    assert huge_frames[0]["events"] == [huge]


def _serialization_ratio(count: int) -> float:
    """分帧一批事件时，内部序列化的总字节数相对于事件本身数据量的倍数。"""
    bridge = SocketBridge(_FakeSocketServer(), "session-1")
    events = _delta_events(count)
    payload_bytes = sum(
        len(json.dumps(event, separators=(",", ":")).encode("utf-8")) for event in events
    )

    serialized_bytes = 0

    def counting_dumps(*args: object, **kwargs: object) -> str:
        nonlocal serialized_bytes
        result = json.dumps(*args, **kwargs)
        serialized_bytes += len(result)
        return result

    # 只替换 bridge 模块里的 json 名字绑定。早先这里打的是 stdlib json 模块本身
    # 的 dumps 属性，补丁期间任何后台线程的 json.dumps 都会被计进来——一旦这个
    # 文件将来引入会调 json 的守护线程（exporter、watchdog 之类），测试就会静默
    # 变 flaky。
    with mock.patch.object(bridge_module, "json", SimpleNamespace(dumps=counting_dumps)):
        bridge._raw_event_frames(events)

    return serialized_bytes / payload_bytes


def test_raw_event_frames_serialize_each_event_once() -> None:
    """回归 #1578。

    早先的分帧对每个事件都把整个累积批次重新 dumps 一遍。一个 512KB 批次装得下
    约 3200 条 delta，于是同一批数据被序列化了约 3200 次，有效吞吐掉到 0.4 MB/s，
    一次长会话 replay 就把事件循环独占几分钟，服务对所有用户停止响应。

    这里守的是序列化的总字节数，而不是调用次数——旧写法的调用次数同样是每事件
    一次，差别全在每次喂进去多少数据。

    两个规模都要测：单看一个规模只能守住"这个输入下的常数倍"，守不住渐进行为。
    「每 K 条重新 dumps 迄今全部事件」这类退化写法在 N=8000 时只有 1.6 倍，看着
    像线性，到 N=50 万就是 51 倍。真正的线性实现比值不随规模变化。
    """
    small = _serialization_ratio(8000)
    large = _serialization_ratio(32000)

    # 线性实现约等于 1.0 倍；旧写法在 N=8000 时实测约 2025 倍
    assert small < 3
    # 规模翻两番，比值必须持平
    assert large < small * 1.5


@pytest.mark.asyncio
@pytest.mark.parametrize("event_type,payload,status", [
    ("agent:end", {"ok": True, "description": "报表"}, "done"),
    ("agent:end", {"ok": False, "error": "failed"}, "error"),
    ("bg:tasks_completed", {"task_ids": ["bg-1"]}, "done"),
    *[("bg:tasks_completed", {"tasks": [task]}, "error") for task in [
        {"status": "failed"}, {"status": "cancelled"}, {"status": "lost"}, {"exit_code": 2},
    ]],
], ids=["agent-done", "agent-error", "background-done", "bg-failed", "bg-cancelled", "bg-lost", "bg-exit-code"])
async def test_task_endings_reach_status_subscribers_without_turn_stream(
    event_type: str, payload: dict[str, object], status: str,
) -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")
    bridge.on_event(Event(type=event_type, session_id="session-1", payload=payload))
    await _wait_until(lambda: any(name == "system:notification" for name, _, _ in sio.emitted))
    notifications = [(name, data) for name, data, room in sio.emitted if room == status_room("session-1")]
    assert len(notifications) == 1
    name, data = notifications[0]
    assert name == "system:notification"
    assert data["notification_type"] == event_type
    assert data["status"] == status
    assert not any(name == "system:notification" and room == "session-1" for name, _, room in sio.emitted)


@pytest.mark.asyncio
@pytest.mark.parametrize("run_status", ["paused", "cancelled", "interrupted"])
async def test_nonterminal_agent_end_does_not_notify_status_room(run_status):
    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")
    await bridge._emit_control_event("agent:end", {"ok": True, "run_status": run_status})
    assert not any(name == "system:notification" for name, _, _ in sio.emitted)


@pytest.mark.asyncio
@pytest.mark.parametrize("disconnect_after_frame", [False, True], ids=["queued", "replaying"])
async def test_disconnected_replay_stops_without_joining_or_blocking_loop(
    monkeypatch: pytest.MonkeyPatch, disconnect_after_frame: bool,
) -> None:
    import threading

    connected = True
    prepared_off_loop: list[bool] = []
    main_thread = threading.get_ident()

    class ReplaySocket(_FakeSocketServer):
        async def emit(self, event, payload, room=None, to=None, **_kwargs):
            nonlocal connected
            self.emitted.append((event, payload, to or room))
            if to is not None:
                connected = False

        async def leave_room(self, *_args):
            pass

        async def enter_room(self, *_args):
            pytest.fail("disconnected client must not rejoin")

    sio = ReplaySocket()
    sio.manager.is_connected = lambda *_args: connected
    bridge = SocketBridge(sio, "session-1")
    bridge._event_buffer = [
        {"type": "llm:content:delta", "payload": {"content": "x" * 100}, "stream_sequence": i}
        for i in range(3)
    ]
    original_frames = bridge._raw_event_frames

    def prepare(events):
        prepared_off_loop.append(threading.get_ident() != main_thread)
        return original_frames(events)

    monkeypatch.setattr(bridge, "_raw_event_frames", prepare)
    monkeypatch.setattr(bridge_module, "_RAW_SOCKET_PAYLOAD_LIMIT", 150)
    await bridge._raw_emit_lock.acquire()
    replay = asyncio.create_task(bridge.replay_and_subscribe("sid-1", "session-1"))
    await asyncio.sleep(0)
    if not disconnect_after_frame:
        connected = False
    bridge._raw_emit_lock.release()
    assert await replay is False
    assert len(sio.emitted) == (1 if disconnect_after_frame else 0)
    assert prepared_off_loop == ([True] if disconnect_after_frame else [])
    assert not bridge._raw_emit_lock.locked()


@pytest.mark.asyncio
async def test_session_created_carries_list_item_and_degrades_to_id(monkeypatch) -> None:
    """session:created 带上与列表项同形的会话；读不到时退回只带 session_id 的旧载荷。"""
    sio = _FakeSocketServer()
    monkeypatch.setattr(
        bridge_module,
        "_load_created_session",
        lambda user_id, session_id: {"id": session_id, "user_id": user_id, "intent": "新对话"},
    )
    await bridge_module.broadcast_session_created(sio, "u1", "s1")

    def _unreadable(_user_id: str, _session_id: str) -> None:
        raise RuntimeError("index unavailable")

    monkeypatch.setattr(bridge_module, "_load_created_session", _unreadable)
    await bridge_module.broadcast_session_created(sio, "u1", "s2")

    assert sio.emitted == [
        (
            "session:created",
            {"session_id": "s1", "session": {"id": "s1", "user_id": "u1", "intent": "新对话"}},
            "user:u1",
        ),
        ("session:created", {"session_id": "s2"}, "user:u1"),
    ]
