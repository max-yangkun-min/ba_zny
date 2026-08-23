"""流式 delta 合并节流（#1142）：投影构建/广播次数与 delta 数量解耦。"""

from __future__ import annotations

import asyncio

import pytest

from blade_agent.core.events import Event
from blade_agent.host.projections import PatchEnvelope, ProjectionBuilder, TurnProjection
from blade_agent.host.projections.builder import STREAM_DELTA_FLUSH_INTERVAL
from blade_agent.server.bridge import SocketBridge, _RAW_EVENT_FLUSH_INTERVAL

from tests.projection_fixtures import event


class _FakeClock:
    def __init__(self) -> None:
        self.now = 100.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def _builder_with_clock() -> tuple[ProjectionBuilder, _FakeClock]:
    clock = _FakeClock()
    return ProjectionBuilder(clock=clock), clock


def test_content_deltas_merge_within_flush_window() -> None:
    builder, clock = _builder_with_clock()
    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))

    first = builder.on_event(
        event("llm:content:delta", seconds=1, payload={"loop_name": "root", "content": "你"})
    )
    assert isinstance(first, PatchEnvelope)
    assert first.data["turn"]["blocks"][0]["content"] == "你"

    # 窗口内的 delta 只累积，不构建投影
    assert builder.on_event(
        event("llm:content:delta", seconds=1, payload={"loop_name": "root", "content": "好"})
    ) is None
    assert builder.on_event(
        event("llm:content:delta", seconds=1, payload={"loop_name": "root", "content": "呀"})
    ) is None
    assert builder.has_pending_deltas()

    clock.advance(STREAM_DELTA_FLUSH_INTERVAL + 0.01)
    merged = builder.on_event(
        event("llm:content:delta", seconds=1, payload={"loop_name": "root", "content": "！"})
    )
    assert isinstance(merged, PatchEnvelope)
    assert merged.data["turn"]["blocks"][0]["content"] == "你好呀！"
    assert not builder.has_pending_deltas()


def test_pending_deltas_merge_before_turn_finalizes() -> None:
    builder, _clock = _builder_with_clock()
    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    builder.on_event(
        event("llm:content:delta", seconds=1, payload={"loop_name": "root", "content": "结"})
    )
    assert builder.on_event(
        event("llm:content:delta", seconds=1, payload={"loop_name": "root", "content": "果"})
    ) is None

    done = builder.on_event(
        event("llm:response:done", seconds=2, payload={"loop_name": "root"})
    )
    assert isinstance(done, TurnProjection)
    assert done.status == "completed"
    assert done.blocks[0].content == "结果"


def test_block_kind_switch_flushes_previous_buffer_in_order() -> None:
    builder, _clock = _builder_with_clock()
    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    builder.on_event(
        event("llm:thinking:delta", seconds=1, payload={"loop_name": "root", "content": "想"})
    )
    # 与缓冲类型不同的 delta 会先把旧缓冲合并进 state，保持块顺序
    assert builder.on_event(
        event("llm:content:delta", seconds=1, payload={"loop_name": "root", "content": "说A"})
    ) is None
    assert builder.on_event(
        event("llm:thinking:delta", seconds=1, payload={"loop_name": "root", "content": "再想"})
    ) is None

    done = builder.on_event(
        event("llm:response:done", seconds=2, payload={"loop_name": "root"})
    )
    assert isinstance(done, TurnProjection)
    assert [(block.type, block.content) for block in done.blocks] == [
        ("thinking", "想"),
        ("text", "说A"),
        ("thinking", "再想"),
    ]


def test_tool_call_argument_deltas_merge_within_flush_window() -> None:
    builder, clock = _builder_with_clock()
    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    builder.on_event(
        event(
            "llm:tool_call:created",
            seconds=1,
            payload={"loop_name": "root", "id": "call_1", "function": {"name": "Write", "arguments": ""}},
        )
    )

    def arg_delta(delta: str) -> Event:
        return event(
            "llm:tool_call:arguments:delta",
            seconds=1,
            payload={"loop_name": "root", "id": "call_1", "arguments_delta": delta},
        )

    # created 事件刚发过补丁，窗口内的参数 delta 被压下
    assert builder.on_event(arg_delta('{"file_path":')) is None
    assert builder.on_event(arg_delta('"a.txt",')) is None

    clock.advance(STREAM_DELTA_FLUSH_INTERVAL + 0.01)
    merged = builder.on_event(arg_delta('"content":"hi"}'))
    assert isinstance(merged, PatchEnvelope)
    tool_call = merged.data["turn"]["tool_calls"][0]
    assert tool_call["arguments"] == '{"file_path":"a.txt","content":"hi"}'


def test_flush_pending_deltas_emits_suppressed_content() -> None:
    builder, _clock = _builder_with_clock()
    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    builder.on_event(
        event("llm:content:delta", seconds=1, payload={"loop_name": "root", "content": "你"})
    )
    assert builder.on_event(
        event("llm:content:delta", seconds=1, payload={"loop_name": "root", "content": "好"})
    ) is None

    patches = builder.flush_pending_deltas()
    assert len(patches) == 1
    assert patches[0].data["turn"]["blocks"][0]["content"] == "你好"
    assert not builder.has_pending_deltas()
    assert builder.flush_pending_deltas() == []


@pytest.mark.asyncio
async def test_socket_bridge_trailing_flush_emits_suppressed_deltas() -> None:
    class _FakeSocketServer:
        def __init__(self) -> None:
            self.emitted: list[tuple[str, dict[str, object], str | None]] = []

        async def emit(self, event_name: str, payload: dict[str, object], room: str | None = None) -> None:
            self.emitted.append((event_name, payload, room))

    sio = _FakeSocketServer()
    bridge = SocketBridge(sio, "session-1")

    def send(event_type: str, payload: dict[str, object]) -> None:
        bridge.on_event(Event(type=event_type, session_id="session-1", payload=payload))

    send("loop:turn", {"loop_name": "root", "turn": 1})
    send("llm:content:delta", {"loop_name": "root", "content": "你"})
    send("llm:content:delta", {"loop_name": "root", "content": "好"})
    await asyncio.sleep(_RAW_EVENT_FLUSH_INTERVAL + 0.05)

    # main room 现在通过 turn:events 转发原始事件（不走 projection builder）
    batches = [payload for name, payload, _room in sio.emitted if name == "turn:events"]
    assert len(batches) >= 1
    # loop:turn 与紧随其后的 delta 合并为一个短批次。
    first_events = batches[0]["events"]
    assert any(e["type"] == "loop:turn" for e in first_events)

    # 尾部冲刷后，所有 delta 都已通过 turn:events 发出。
    batches = [payload for name, payload, _room in sio.emitted if name == "turn:events"]
    all_events = [e for b in batches for e in b["events"]]
    delta_events = [e for e in all_events if e["type"] == "llm:content:delta"]
    assert len(delta_events) == 2
    assert delta_events[0]["payload"]["content"] == "你"
    assert delta_events[1]["payload"]["content"] == "好"
    assert isinstance(delta_events[0]["payload"]["_ba_observed_monotonic_ns"], int)
    assert isinstance(delta_events[1]["payload"]["_ba_observed_monotonic_ns"], int)
    assert (
        delta_events[1]["payload"]["_ba_observed_monotonic_ns"]
        >= delta_events[0]["payload"]["_ba_observed_monotonic_ns"]
    )


def test_content_delta_wire_timing_does_not_mutate_engine_event() -> None:
    class _FakeSocketServer:
        async def emit(self, *args: object, **kwargs: object) -> None:
            return None

    bridge = SocketBridge(_FakeSocketServer(), "session-1")
    payload: dict[str, object] = {"loop_name": "root", "content": "hello"}
    wire = bridge._to_wire_event(
        Event(type="llm:content:delta", session_id="session-1", payload=payload)
    )

    assert wire["payload"]["content"] == "hello"
    assert isinstance(wire["payload"]["_ba_observed_monotonic_ns"], int)
    assert "_ba_observed_monotonic_ns" not in payload


def test_agent_board_partial_arguments_accumulate_with_throttle() -> None:
    class _FakeSocketServer:
        async def emit(self, *args: object, **kwargs: object) -> None:
            return None

    bridge = SocketBridge(_FakeSocketServer(), "session-1")

    def arg_event(index: int, name: str, delta: str) -> Event:
        return Event(
            type="llm:tool_call:created",
            session_id="session-1",
            payload={
                "index": index,
                "id": f"call_{index}",
                "function": {"name": name},
                "arguments_delta": delta,
            },
        )

    # 首个 delta 立即返回（前端尽快看到预览），窗口内后续 delta 只累积
    assert bridge._accumulated_partial_arguments(arg_event(0, "file:Write", '{"file_path":')) == '{"file_path":'
    assert bridge._accumulated_partial_arguments(arg_event(0, "file:Write", '"a.txt",')) is None
    bridge._agent_board_partial_emit_at["session-1:0"] = 0.0
    assert (
        bridge._accumulated_partial_arguments(arg_event(0, "file:Write", '"content":"hi"}'))
        == '{"file_path":"a.txt","content":"hi"}'
    )

    # 非文件操作工具不累积
    assert bridge._accumulated_partial_arguments(arg_event(1, "Bash", '{"command":"ls"}')) is None
    assert "session-1:1" not in bridge._agent_board_tool_call_arguments

    # response:done 清理累积器（index=0 的键必须能对上）
    bridge._clear_partial_argument_accumulators(
        Event(
            type="llm:response:done",
            session_id="session-1",
            payload={"tool_calls": [{"id": "call_0"}]},
        )
    )
    assert "session-1:0" not in bridge._agent_board_tool_call_arguments
    assert "session-1:0" not in bridge._agent_board_partial_emit_at
