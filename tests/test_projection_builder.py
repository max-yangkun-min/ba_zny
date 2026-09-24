from __future__ import annotations

import pytest

from blade_agent.core.events import Event
from blade_agent.host.projections import PatchEnvelope, ProjectionBuilder, TurnKind, TurnProjection

from tests.projection_fixtures import FakeHistoryStore, event, strip_turn


def test_live_turn_started_at_has_utc_timezone() -> None:
    turn = ProjectionBuilder().on_event(
        Event(type="loop:turn", payload={"loop_name": "root", "model": "test"})
    )

    assert isinstance(turn, TurnProjection)
    assert turn.started_at is not None
    assert turn.started_at.endswith("+00:00")


def test_projection_builder_emits_identified_ask_answer_marker() -> None:
    result = ProjectionBuilder().on_event(
        event(
            "loop:ask_user_answer",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_call_id": "ask-1",
                "entry_id": "answer-1",
                "client_request_id": "request-1",
                "answer_data": {
                    "tool_call_id": "ask-1",
                    "selections": {"0": [0]},
                    "custom": {},
                    "answer": "选择 A",
                },
            },
        )
    )

    assert isinstance(result, TurnProjection)
    assert result.turn_id == "answer-1"
    assert result.client_request_id == "request-1"
    assert result.blocks[0].type == "ask_user_answer"
    assert result.blocks[0].content["answer"] == "选择 A"


def test_mode_change_event_uses_history_entry_id() -> None:
    builder = ProjectionBuilder()
    marker = builder.on_event(
        event(
            "mode:change",
            seconds=1,
            payload={
                "loop_name": "root",
                "from": "executing",
                "to": "planning",
                "entry_id": "mode-1",
            },
        )
    )
    assert isinstance(marker, TurnProjection)
    assert marker.id == marker.turn_id == "mode-1"
    history = builder.from_history(
        FakeHistoryStore(
            [
                {
                    "id": "mode-1",
                    "kind": "mode_change",
                    "loop_name": "root",
                    "data": {"from": "executing", "to": "planning"},
                }
            ]
        )
    )
    assert history[0].id == marker.id


def test_projection_builder_marks_failed_partial_history_turn() -> None:
    turns = ProjectionBuilder().from_history(
        FakeHistoryStore(
            [
                {
                    "id": "failed-turn",
                    "kind": "message",
                    "loop_name": "root",
                    "message": {
                        "role": "assistant",
                        "content": "已经处理了一半",
                        "_error": True,
                    },
                }
            ]
        )
    )

    assert len(turns) == 1
    assert turns[0].status == "failed"
    assert turns[0].blocks[0].content == "已经处理了一半"


def test_failed_turn_restores_its_persisted_error_text() -> None:
    class Store(FakeHistoryStore):
        def annotations(self) -> list[dict]:
            return [{
                "kind": "turn_error",
                "data": {"turn_id": "failed-turn", "error_message": "模型服务暂时不可用"},
            }]

    turns = ProjectionBuilder().from_history(Store([{
        "id": "failed-turn", "kind": "message", "loop_name": "root",
        "message": {"role": "assistant", "content": "半截回复", "_error": True},
    }]))

    assert turns[0].status == "failed"
    assert turns[0].error_message == "模型服务暂时不可用"
    direct = ProjectionBuilder().from_history(FakeHistoryStore([{
        "id": "failed-direct", "kind": "message", "loop_name": "root",
        "message": {
            "role": "assistant", "content": "", "_error": True,
            "_error_message": "沙盒运行环境暂时不可用",
        },
    }]))
    assert direct[0].error_message == "沙盒运行环境暂时不可用"


def test_projection_builder_drops_partial_tool_call_from_failed_history_turn() -> None:
    turns = ProjectionBuilder().from_history(
        FakeHistoryStore(
            [
                {
                    "id": "failed-tool-turn",
                    "kind": "message",
                    "loop_name": "root",
                    "message": {
                        "role": "assistant",
                        "content": "已经处理了一半",
                        "_blocks": [
                            {"type": "text", "text": "已经处理了一半"},
                            {
                                "type": "tool_call",
                                "id": "partial-call",
                                "name": "Write",
                                "arguments": '{"file_path":',
                            },
                        ],
                        "tool_calls": [
                            {
                                "id": "partial-call",
                                "function": {
                                    "name": "Write",
                                    "arguments": '{"file_path":',
                                },
                            }
                        ],
                        "_error": True,
                        "_first_token_ms": 180,
                        "_stream_duration_ms": 420,
                    },
                }
            ]
        )
    )

    assert len(turns) == 1
    assert turns[0].status == "failed"
    assert turns[0].tool_calls == []
    assert [block.type for block in turns[0].blocks] == ["text"]
    assert turns[0].blocks[0].content == "已经处理了一半"
    assert turns[0].first_token_ms == 180
    assert turns[0].stream_duration_ms == 420


def test_projection_builder_marks_interrupted_partial_history_turn() -> None:
    """历史加载出的中断轮次要和流式时一样显示"已中断"，不是"失败"。"""
    turns = ProjectionBuilder().from_history(
        FakeHistoryStore(
            [
                {
                    "id": "interrupted-turn",
                    "kind": "message",
                    "loop_name": "root",
                    "message": {
                        "role": "assistant",
                        "content": "已经处理了一半",
                        "_interrupted": True,
                    },
                }
            ]
        )
    )

    assert len(turns) == 1
    assert turns[0].status == "interrupted"
    assert turns[0].blocks[0].content == "已经处理了一半"


def test_projection_builder_restores_persisted_first_token_delivery() -> None:
    history = FakeHistoryStore(
        [
            {
                "id": "timed-turn",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "assistant", "content": "完成"},
            }
        ]
    )
    history.annotations = lambda: [
        {
            "kind": "turn_timing",
            "loop_name": "root",
            "data": {
                "turn_id": "timed-turn",
                "first_token_delivery_ms": 18.5,
            },
        }
    ]

    turns = ProjectionBuilder().from_history(history)

    assert turns[0].first_token_delivery_ms == 18.5


def test_projection_builder_removes_incomplete_tool_call_from_failed_turn() -> None:
    builder = ProjectionBuilder(delta_flush_interval=0)
    builder.on_event(
        event(
            "loop:turn",
            seconds=0,
            payload={"loop_name": "root", "turn_id": "failed-turn"},
        )
    )
    builder.on_event(
        event(
            "llm:content:delta",
            seconds=1,
            payload={"loop_name": "root", "content": "已经处理了一半"},
        )
    )
    builder.on_event(
        event(
            "llm:tool_call:created",
            seconds=2,
            payload={
                "loop_name": "root",
                "id": "partial-call",
                "function": {"name": "Write", "arguments": '{"file_path":'},
            },
        )
    )

    turn = builder.on_event(
        event(
            "chat:end",
            seconds=3,
            payload={"loop_name": "root", "status": "failed"},
        )
    )

    assert isinstance(turn, TurnProjection)
    assert turn.status == "failed"
    assert turn.tool_calls == []
    assert [block.type for block in turn.blocks] == ["text"]


def test_projection_builder_keeps_complete_tool_call_when_later_step_fails() -> None:
    builder = ProjectionBuilder(delta_flush_interval=0)
    builder.on_event(
        event(
            "loop:turn",
            seconds=0,
            payload={"loop_name": "root", "turn_id": "failed-turn"},
        )
    )
    tool_call = {
        "id": "complete-call",
        "function": {"name": "Write", "arguments": '{"file_path":"done.txt"}'},
    }
    builder.on_event(
        event(
            "llm:tool_call:created",
            seconds=1,
            payload={"loop_name": "root", **tool_call},
        )
    )
    builder.on_event(
        event(
            "llm:response:done",
            seconds=2,
            payload={"loop_name": "root", "tool_calls": [tool_call]},
        )
    )

    turn = builder.on_event(
        event(
            "chat:end",
            seconds=3,
            payload={"loop_name": "root", "status": "failed"},
        )
    )

    assert isinstance(turn, TurnProjection)
    assert turn.status == "failed"
    assert [tool.id for tool in turn.tool_calls] == ["complete-call"]
    assert [block.type for block in turn.blocks] == ["tool_use"]


def test_projection_builder_removes_incomplete_child_tool_on_agent_error() -> None:
    builder = ProjectionBuilder(delta_flush_interval=0)
    builder.on_event(
        event(
            "loop:turn",
            seconds=0,
            payload={"loop_name": "agent:child", "turn_id": "child-turn"},
        )
    )
    builder.on_event(
        event(
            "llm:tool_call:created",
            seconds=1,
            payload={
                "loop_name": "agent:child",
                "id": "partial-call",
                "function": {"name": "Write", "arguments": '{"file_path":'},
            },
        )
    )

    turn = builder.on_event(
        event(
            "agent:end",
            seconds=2,
            payload={"loop_name": "agent:child", "ok": False, "error": "断流"},
        )
    )

    assert isinstance(turn, TurnProjection)
    assert turn.status == "failed"
    assert turn.tool_calls == []
    assert [block.type for block in turn.blocks] == ["system_notification"]


def test_projection_builder_on_event_accumulates_blocks_and_sequences() -> None:
    # delta_flush_interval=0 关闭流式 delta 合并窗口，逐 delta 断言补丁序列
    builder = ProjectionBuilder(
        lambda name: {"Bash": "执行命令"}.get(name, name),
        delta_flush_interval=0,
    )

    outputs = [
        builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1, "model": "gpt-5"})),
        builder.on_event(event("llm:thinking:delta", seconds=1, payload={"loop_name": "root", "content": "先分析", "first_token_ms": 300, "first_token_delivery_ms": 24.5})),
        builder.on_event(event("llm:content:delta", seconds=2, payload={"loop_name": "root", "content": "读取"})),
        builder.on_event(event("llm:content:delta", seconds=3, payload={"loop_name": "root", "content": "文件"})),
        builder.on_event(
            event(
                "llm:tool_call:created",
                seconds=4,
                payload={
                    "loop_name": "root",
                    "id": "call_1",
                    "function": {"name": "Bash", "arguments": '{"command":"ls","description":"列出目录"}'},
                },
            )
        ),
        builder.on_event(
            event(
                "llm:response:done",
                seconds=5,
                payload={
                    "loop_name": "root",
                    "model": "gpt-5",
                    "usage": {"total_tokens": 12},
                    "first_token_ms": 300,
                    "stream_duration_ms": 1_700,
                    "started_at": "2026-01-01T00:00:00.000000+00:00",
                    "duration_ms": 5_800,
                    "tool_calls": [
                        {
                            "id": "call_1",
                            "function": {
                                "name": "Bash",
                                "arguments": '{"command":"ls","description":"列出目录"}',
                            },
                        }
                    ],
                },
            )
        ),
        builder.on_event(
            event("tool:result:done", seconds=6, payload={"loop_name": "root", "tool_call_id": "call_1", "content": "ok"})
        ),
        builder.on_event(
            event(
                "mode:change",
                seconds=7,
                payload={"loop_name": "root", "from": "executing", "to": "planning"},
            )
        ),
    ]

    realized = [item for item in outputs if item is not None]
    assert [item.sequence for item in realized] == [1, 2, 3, 4, 5, 6, 7, 8]

    start = realized[0]
    assert isinstance(start, TurnProjection)
    assert start.status == "streaming"

    patches = [item for item in realized if isinstance(item, PatchEnvelope)]
    assert [patch.sequence for patch in patches] == [2, 3, 4, 5, 6]

    end = realized[6]
    assert isinstance(end, TurnProjection)
    assert end.status == "completed"
    # 模型时长来自生产者的真实请求区间，不再用事件时间差冒充（#2581 A1/I1）。
    assert end.duration_ms == 5_800
    assert end.started_at == "2026-01-01T00:00:00.000000+00:00"
    assert end.model == "gpt-5"
    assert end.usage == {"total_tokens": 12}
    assert end.first_token_ms == 300
    assert end.stream_duration_ms == 1_700
    assert end.first_token_delivery_ms == 24.5
    assert [block.type for block in end.blocks] == ["thinking", "text", "tool_use", "tool_result"]
    assert end.blocks[0].content == "先分析"
    assert end.blocks[1].content == "读取文件"
    assert end.blocks[2].content == '{"command":"ls","description":"列出目录"}'
    assert end.blocks[3].content == "ok"
    assert end.tool_calls[0].display_name == "执行命令"
    assert end.tool_calls[0].arguments == '{"command":"ls","description":"列出目录"}'
    assert end.tool_calls[0].status == "done"
    assert end.tool_calls[0].result == "ok"

    marker = realized[7]
    assert isinstance(marker, TurnProjection)
    assert marker.blocks[0].type == "mode_change"
    assert marker.blocks[0].content == {"from": "executing", "to": "planning"}


def test_projection_builder_applies_late_delivery_to_finalized_text_turn() -> None:
    builder = ProjectionBuilder(delta_flush_interval=0)
    builder.on_event(
        event(
            "loop:turn",
            seconds=0,
            payload={"loop_name": "root", "turn_id": "text-turn"},
        )
    )
    builder.on_event(
        event(
            "llm:content:delta",
            seconds=1,
            payload={"loop_name": "root", "content": "完成", "first_token_ms": 200},
        )
    )
    finalized = builder.on_event(
        event(
            "llm:response:done",
            seconds=2,
            payload={
                "loop_name": "root",
                "content": "完成",
                "first_token_ms": 200,
                "stream_duration_ms": 800,
            },
        )
    )
    assert isinstance(finalized, TurnProjection)
    assert finalized.first_token_delivery_ms is None

    builder.on_event(
        event(
            "loop:turn",
            seconds=3,
            payload={"loop_name": "root", "turn_id": "next-turn"},
        )
    )

    delivered = builder.on_event(
        event(
            "llm:first_token:delivered",
            seconds=4,
            payload={
                "loop_name": "root",
                "turn_id": "text-turn",
                "first_token_delivery_ms": 18.5,
            },
        )
    )

    assert isinstance(delivered, TurnProjection)
    assert delivered.turn_id == "text-turn"
    assert delivered.status == "completed"
    assert delivered.first_token_delivery_ms == 18.5
    assert delivered.sequence > finalized.sequence

    next_turn = builder.on_event(
        event(
            "llm:response:done",
            seconds=5,
            payload={"loop_name": "root", "content": "下一轮"},
        )
    )
    assert isinstance(next_turn, TurnProjection)
    assert next_turn.turn_id == "next-turn"
    assert next_turn.first_token_delivery_ms is None


def test_projection_builder_waits_for_pause_tool_until_chat_end() -> None:
    builder = ProjectionBuilder()

    outputs = [
        builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1})),
        builder.on_event(
            event(
                "llm:response:done",
                seconds=1,
                payload={
                    "loop_name": "root",
                    "tool_calls": [{"id": "call_pause", "function": {"name": "ExitPlanMode", "arguments": "{}"}}],
                },
            )
        ),
        builder.on_event(
            event(
                "tool:result:done",
                seconds=2,
                payload={"loop_name": "root", "tool_call_id": "call_pause", "content": '{"status":"awaiting_confirmation"}'},
            )
        ),
        builder.on_event(event("chat:end", seconds=3, payload={"loop_name": "root", "status": "paused"})),
    ]

    realized = [item for item in outputs if item is not None]
    assert isinstance(realized[2], PatchEnvelope)
    assert isinstance(realized[3], TurnProjection)
    assert realized[3].status == "paused"
    assert realized[3].tool_calls[0].status == "done"


def test_projection_builder_streams_tool_result_delta_then_final_result() -> None:
    builder = ProjectionBuilder(
        lambda name: {"Bash": "执行命令"}.get(name, name),
        delta_flush_interval=0,
    )

    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root"}))
    builder.on_event(
        event(
            "llm:response:done",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_calls": [
                    {"id": "call_1", "function": {"name": "Bash", "arguments": "{}"}}
                ],
            },
        )
    )
    patch = builder.on_event(
        event(
            "tool:result:delta",
            seconds=2,
            payload={"loop_name": "root", "tool_call_id": "call_1", "content": "hel"},
        )
    )
    assert isinstance(patch, PatchEnvelope)
    turn = patch.data["turn"]
    assert turn["tool_calls"][0]["result"] == "hel"
    assert [block["type"] for block in turn["blocks"]] == ["tool_use", "tool_result"]
    assert turn["blocks"][1]["content"] == "hel"

    final = builder.on_event(
        event(
            "tool:result:done",
            seconds=3,
            payload={"loop_name": "root", "tool_call_id": "call_1", "content": "hello"},
        )
    )

    assert isinstance(final, TurnProjection)
    assert [block.type for block in final.blocks] == ["tool_use", "tool_result"]
    assert final.blocks[1].content == "hello"
    assert final.tool_calls[0].result == "hello"
    assert final.tool_calls[0].status == "done"


def test_projection_builder_honors_explicit_tool_result_error() -> None:
    builder = ProjectionBuilder(delta_flush_interval=0)
    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root"}))
    builder.on_event(
        event(
            "llm:response:done",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "function": {"name": "Bash", "arguments": "{}"},
                    }
                ],
            },
        )
    )
    result = builder.on_event(
        event(
            "tool:result:done",
            seconds=2,
            payload={
                "loop_name": "root",
                "tool_call_id": "call_1",
                "content": "command failed",
                "is_error": True,
            },
        )
    )
    assert isinstance(result, TurnProjection)
    assert result.tool_calls[0].status == "error"


def test_projection_builder_streams_tool_call_argument_delta() -> None:
    builder = ProjectionBuilder(
        lambda name: {"Write": "写入文件"}.get(name, name),
        delta_flush_interval=0,
    )

    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root"}))
    patch = builder.on_event(
        event(
            "llm:tool_call:created",
            seconds=1,
            payload={
                "loop_name": "root",
                "id": "call_1",
                "function": {"name": "Write", "arguments": ""},
            },
        )
    )
    assert isinstance(patch, PatchEnvelope)

    patch = builder.on_event(
        event(
            "llm:tool_call:arguments:delta",
            seconds=2,
            payload={
                "loop_name": "root",
                "id": "call_1",
                "function": {"name": "Write"},
                "arguments_delta": '{"file_path":"demo.py",',
            },
        )
    )
    assert isinstance(patch, PatchEnvelope)
    patch = builder.on_event(
        event(
            "llm:tool_call:arguments:delta",
            seconds=3,
            payload={
                "loop_name": "root",
                "id": "call_1",
                "function": {"name": "Write"},
                "arguments_delta": '"content":"print(1)"}',
            },
        )
    )

    assert isinstance(patch, PatchEnvelope)
    turn = patch.data["turn"]
    assert turn["tool_calls"][0]["display_name"] == "写入文件"
    assert turn["tool_calls"][0]["arguments"] == '{"file_path":"demo.py","content":"print(1)"}'
    assert turn["blocks"][0]["type"] == "tool_use"
    assert turn["blocks"][0]["content"] == '{"file_path":"demo.py","content":"print(1)"}'


def test_projection_builder_resets_partial_stream_before_retry() -> None:
    builder = ProjectionBuilder(delta_flush_interval=0)
    builder.on_event(
        event(
            "loop:turn",
            seconds=0,
            payload={"loop_name": "root", "turn_id": "retry-turn"},
        )
    )
    builder.on_event(
        event(
            "llm:content:delta",
            seconds=1,
            payload={"loop_name": "root", "content": "第一次未完成"},
        )
    )
    builder.on_event(
        event(
            "llm:tool_call:created",
            seconds=2,
            payload={
                "loop_name": "root",
                "id": "partial-call",
                "function": {"name": "Write", "arguments": '{"file_path":'},
            },
        )
    )
    builder.on_event(
        event(
            "llm:stream:reset",
            seconds=3,
            payload={"loop_name": "root"},
        )
    )

    patch = builder.on_event(
        event(
            "llm:content:delta",
            seconds=4,
            payload={"loop_name": "root", "content": "第二次已恢复"},
        )
    )

    assert isinstance(patch, PatchEnvelope)
    turn = patch.data["turn"]
    assert turn["tool_calls"] == []
    assert [
        (block["type"], block["content"])
        for block in turn["blocks"]
    ] == [("text", "第二次已恢复")]


def test_projection_builder_reset_drops_deltas_still_inside_flush_window() -> None:
    """节流窗口里还压着 delta 时收到 reset，这段碎片也不能留到重试的投影里。

    非 delta 事件进入 on_event 时会先把缓冲合并进 TurnState，reset 紧接着清空，
    所以 _sync_patch 里的再次合并拿不到东西。这条用例把这个顺序钉住。
    """
    clock = 1000.0
    builder = ProjectionBuilder(delta_flush_interval=0.05, clock=lambda: clock)
    builder.on_event(
        event("loop:turn", seconds=0, payload={"loop_name": "root", "turn_id": "retry-turn"})
    )
    builder.on_event(
        event("llm:content:delta", seconds=1, payload={"loop_name": "root", "content": "第一片"})
    )
    buffered = builder.on_event(
        event("llm:content:delta", seconds=2, payload={"loop_name": "root", "content": "窗口内第二片"})
    )
    assert buffered is None, "第二片必须还压在节流缓冲里，否则这条用例没覆盖到目标场景"

    patch = builder.on_event(
        event("llm:stream:reset", seconds=3, payload={"loop_name": "root"})
    )

    assert isinstance(patch, PatchEnvelope)
    assert patch.data["turn"]["blocks"] == []
    assert builder.has_pending_deltas() is False


def test_projection_builder_marks_last_turn_interrupted_on_chat_end() -> None:
    builder = ProjectionBuilder()

    start = builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    final = builder.on_event(event("chat:end", seconds=1, payload={"loop_name": "root", "status": "interrupted"}))

    assert isinstance(start, TurnProjection)
    assert isinstance(final, TurnProjection)
    assert final.turn_id == start.turn_id
    assert final.status == "interrupted"


def test_projection_builder_generates_unique_stream_turn_ids_across_chat_runs() -> None:
    builder = ProjectionBuilder()

    first_start = builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    first_end = builder.on_event(event("llm:response:done", seconds=1, payload={"loop_name": "root", "content": "first"}))
    second_start = builder.on_event(event("loop:turn", seconds=2, payload={"loop_name": "root", "turn": 1}))

    assert isinstance(first_start, TurnProjection)
    assert isinstance(first_end, TurnProjection)
    assert isinstance(second_start, TurnProjection)
    assert first_start.turn_id == first_end.turn_id
    assert second_start.turn_id != first_start.turn_id


def test_projection_builder_generates_unique_turn_ids_across_builder_instances() -> None:
    first_builder = ProjectionBuilder()
    second_builder = ProjectionBuilder()

    first_start = first_builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    second_start = second_builder.on_event(event("loop:turn", seconds=1, payload={"loop_name": "root", "turn": 1}))

    assert isinstance(first_start, TurnProjection)
    assert isinstance(second_start, TurnProjection)
    assert first_start.turn_id != second_start.turn_id


def test_projection_builder_plan_status_keeps_status_payload() -> None:
    builder = ProjectionBuilder()

    projection = builder.on_event(
        event(
            "plan:status:update",
            seconds=0,
            payload={"loop_name": "root", "plan_yaml": "title: test", "statuses": {"1": "done"}},
        )
    )

    assert isinstance(projection, TurnProjection)
    assert projection.blocks[0].type == "plan_status"
    assert projection.blocks[0].content == {"plan_yaml": "title: test", "statuses": {"1": "done"}}


def test_projection_builder_from_history_keeps_planning_summary_and_builds_compaction_turn() -> None:
    builder = ProjectionBuilder()
    store = FakeHistoryStore(
        [
            {
                "id": "planning-summary-1",
                "kind": "planning_summary",
                "loop_name": "root",
                "message": {"role": "user", "content": "<planning-summary>summary</planning-summary>"},
            },
            {
                "id": "compaction-1",
                "kind": "compaction",
                "loop_name": "root",
                "message": {"role": "user", "content": "<compaction-summary>\ncompressed context\n</compaction-summary>"},
                "data": {
                    "compaction_id": "cmp-1",
                    "archived_files": [{"relative_path": "archive/cmp-1/demo.json"}],
                    "tokens_before": 100,
                    "tokens_after": 40,
                    "trigger": "auto",
                },
            },
        ]
    )

    projections = builder.from_history(store)

    assert [projection.role for projection in projections] == ["user", "system"]
    assert projections[0].blocks[0].content == "<planning-summary>summary</planning-summary>"
    assert projections[1].kind == TurnKind.COMPACTION
    assert projections[1].compaction_id == "cmp-1"
    assert projections[1].summary_preview == "compressed context"
    assert projections[1].archived_count == 1
    assert projections[1].saved_ratio == 0.6


def test_projection_builder_emits_system_notification_turns() -> None:
    builder = ProjectionBuilder()

    projection = builder.on_event(
        event(
            "bg:started",
            seconds=0,
            payload={"loop_name": "root", "task_id": "task-1", "command": "sleep 1", "description": "run task"},
        )
    )

    assert isinstance(projection, TurnProjection)
    assert projection.role == "system"
    assert projection.blocks[0].type == "system_notification"
    assert projection.blocks[0].content == {
        "notification_type": "bg:started",
        "status": "running",
        "title": "run task",
        "detail": "sleep 1",
        "metadata": {"task_id": "task-1", "command": "sleep 1", "description": "run task"},
    }


def test_projection_builder_keeps_agent_parent_tool_call_id() -> None:
    builder = ProjectionBuilder()

    projection = builder.on_event(
        event(
            "agent:start",
            seconds=0,
            payload={
                "loop_name": "agent:child",
                "description": "前端",
                "prompt": "实现前端",
                "parent_fork_tool_call_id": "fork-frontend",
            },
        )
    )

    assert isinstance(projection, TurnProjection)
    content = projection.blocks[0].content
    assert isinstance(content, dict)
    assert content["metadata"]["parent_fork_tool_call_id"] == "fork-frontend"


def test_projection_builder_restores_parent_fork_tool_call_id_from_history_message() -> None:
    builder = ProjectionBuilder()
    store = FakeHistoryStore(
        [
            {
                "id": "child-message",
                "kind": "message",
                "loop_name": "agent:frontend",
                "message": {
                    "role": "assistant",
                    "content": "完成前端",
                    "_parent_fork_tool_call_id": "fork-frontend",
                },
            },
        ]
    )

    projections = builder.from_history(store)

    assert projections[0].loop_id == "agent:frontend"
    assert projections[0].parent_fork_tool_call_id == "fork-frontend"


def test_projection_builder_workspace_changed_uses_patch_envelope() -> None:
    builder = ProjectionBuilder()

    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    patch = builder.on_event(
        event(
            "workspace:changed",
            seconds=1,
            payload={"loop_name": "root", "tool_call_id": "call_1", "function": {"name": "Write"}},
        )
    )

    assert isinstance(patch, PatchEnvelope)
    assert patch.patch_type == "workspace_changed"
    assert patch.data["workspace_changed"] == {"tool_call_id": "call_1", "tool_name": "Write"}
    assert patch.data["turn"]["turn_id"] == patch.turn_id

    with_paths = builder.on_event(
        event(
            "workspace:changed",
            seconds=2,
            payload={
                "loop_name": "root",
                "tool_call_id": "call_2",
                "function": {"name": "Edit"},
                "paths": ["docs/报告.md", "", 3],
            },
        )
    )
    assert isinstance(with_paths, PatchEnvelope)
    assert with_paths.data["workspace_changed"]["paths"] == ["docs/报告.md"]


def test_projection_builder_workspace_change_notification_matches_history() -> None:
    change = {
        "from": "/root/智能助手工作空间/s1",
        "to": "/root/projects/customer-portal",
        "copy_current_files": True,
        "source": "tool:CD",
        "tool_call_id": "call_cd",
        "files_copied": 3,
    }
    stream_builder = ProjectionBuilder()
    streamed = stream_builder.on_event(
        event(
            "workspace:changed",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_call_id": "call_cd",
                "function": {"name": "CD"},
                "workspace_change": change,
            },
        )
    )
    assert isinstance(streamed, list)
    stream_notification, patch = streamed
    assert isinstance(stream_notification, TurnProjection)
    assert isinstance(patch, PatchEnvelope)
    assert patch.data["workspace_changed"]["workspace_path"] == change["to"]

    history_turn = ProjectionBuilder().from_history(
        FakeHistoryStore(
            [
                {
                    "id": stream_notification.turn_id,
                    "kind": "workspace_change",
                    "loop_name": "root",
                    "data": change,
                }
            ]
        )
    )[0]

    assert strip_turn(stream_notification) == strip_turn(history_turn)


def test_projection_builder_on_event_attaches_tool_ui_block() -> None:
    builder = ProjectionBuilder()

    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    builder.on_event(
        event(
            "llm:response:done",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_calls": [{"id": "call_1", "function": {"name": "UiPreviewHtml", "arguments": "{}"}}],
            },
        )
    )
    patch = builder.on_event(
        event(
            "loop:tool_ui",
            seconds=2,
            payload={
                "loop_name": "root",
                "tool_call_id": "call_1",
                "ui": {"resourceHTML": "<html><body>demo</body></html>", "target": "preview", "height": 240, "title": "演示"},
            },
        )
    )

    assert isinstance(patch, PatchEnvelope)
    turn = patch.data["turn"]
    assert turn is not None
    tool_ui_blocks = [block for block in turn["blocks"] if block["type"] == "tool_ui"]
    assert len(tool_ui_blocks) == 1
    assert tool_ui_blocks[0]["tool_call_id"] == "call_1"
    assert tool_ui_blocks[0]["content"]["title"] == "演示"


def test_projection_builder_final_turn_keeps_tool_ui_block_when_event_arrives_before_result() -> None:
    builder = ProjectionBuilder()

    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    builder.on_event(
        event(
            "llm:response:done",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_calls": [{"id": "call_1", "function": {"name": "UiPreviewHtml", "arguments": "{}"}}],
            },
        )
    )
    builder.on_event(
        event(
            "loop:tool_ui",
            seconds=2,
            payload={
                "loop_name": "root",
                "tool_call_id": "call_1",
                "ui": {"resourceHTML": "<html><body>demo</body></html>", "target": "preview", "height": 240, "title": "演示"},
            },
        )
    )
    final_turn = builder.on_event(
        event("tool:result:done", seconds=3, payload={"loop_name": "root", "tool_call_id": "call_1", "content": "ok"})
    )

    assert isinstance(final_turn, TurnProjection)
    assert any(block.type == "tool_ui" for block in final_turn.blocks)


def test_projection_builder_from_history_reconstructs_final_turns() -> None:
    history = FakeHistoryStore(
        [
            {"id": "u1", "kind": "message", "loop_name": "root", "message": {"role": "user", "content": "你好"}},
            {
                "id": "a1",
                "kind": "message",
                "loop_name": "root",
                "message": {
                    "role": "assistant",
                    "content": "已完成",
                    "_usage": {"total_tokens": 7},
                    "_blocks": [
                        {"type": "thinking", "thinking": "先检查"},
                        {"type": "text", "text": "已完成"},
                        {"type": "tool_call", "id": "call_1", "name": "Bash", "arguments": '{"command":"ls","description":"列出目录"}'},
                    ],
                    "tool_calls": [
                        {"id": "call_1", "function": {"name": "Bash", "arguments": '{"command":"ls","description":"列出目录"}'}}
                    ],
                },
            },
            {"id": "t1", "kind": "message", "loop_name": "root", "message": {"role": "tool", "tool_call_id": "call_1", "content": "ok"}},
            {"id": "p1", "kind": "mode_change", "loop_name": "root", "data": {"from": "executing", "to": "planning"}},
            {"id": "p2", "kind": "mode_change", "loop_name": "root", "data": {"from": "planning", "to": "executing"}},
        ]
    )
    builder = ProjectionBuilder(lambda name: {"Bash": "执行命令"}.get(name, name))

    turns = builder.from_history(history, branch_tip="leaf-1")

    assert history.branch_tip_seen == "leaf-1"
    assert [turn.sequence for turn in turns] == [1, 2, 3, 4]
    assert turns[0].role == "user"
    assert turns[1].usage == {"total_tokens": 7}
    assert [block.type for block in turns[1].blocks] == ["thinking", "text", "tool_use", "tool_result"]
    assert turns[1].tool_calls[0].display_name == "执行命令"
    assert turns[1].tool_calls[0].status == "done"
    assert turns[2].blocks[0].type == "mode_change"
    assert turns[2].blocks[0].content == {"from": "executing", "to": "planning"}
    assert turns[3].blocks[0].type == "mode_change"
    assert turns[3].blocks[0].content == {"from": "planning", "to": "executing"}


def test_projection_builder_keeps_persisted_tool_display_name() -> None:
    history = FakeHistoryStore(
        [
            {
                "id": "a1",
                "kind": "message",
                "loop_name": "root",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "call-1",
                            "display_name": "执行命令",
                            "function": {"name": "Bash", "arguments": "{}"},
                        }
                    ],
                },
            }
        ]
    )

    turns = ProjectionBuilder(lambda _name: "新的工具名称").from_history(history)

    assert turns[0].tool_calls[0].display_name == "执行命令"


def test_projection_builder_from_history_attaches_tool_ui_to_assistant_turn() -> None:
    history = FakeHistoryStore(
        [
            {
                "id": "a1",
                "kind": "message",
                "loop_name": "root",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{"id": "call_1", "function": {"name": "UiInlineHtml", "arguments": "{}"}}],
                },
            },
            {"id": "t1", "kind": "message", "loop_name": "root", "message": {"role": "tool", "tool_call_id": "call_1", "content": '{"message":"ok"}'}},
            {
                "id": "ui1",
                "kind": "tool_ui",
                "loop_name": "root",
                "parent_id": "a1",
                "data": {
                    "tool_call_id": "call_1",
                    "ui": {"resourceHTML": "<html><body>demo</body></html>", "target": "inline", "height": 220, "title": "inline demo"},
                },
            },
        ]
    )

    turns = ProjectionBuilder().from_history(history)

    assert len(turns) == 1
    tool_ui_blocks = [block for block in turns[0].blocks if block.type == "tool_ui"]
    assert len(tool_ui_blocks) == 1
    assert tool_ui_blocks[0].tool_call_id == "call_1"
    assert tool_ui_blocks[0].content == {
        "resourceHTML": "<html><body>demo</body></html>",
        "target": "inline",
        "height": 220,
        "title": "inline demo",
    }


def test_projection_builder_from_history_merges_resumed_child_loop_branch() -> None:
    class BranchingHistoryStore(FakeHistoryStore):
        def __init__(self, all_entries: list[dict], primary_entries: list[dict]) -> None:
            super().__init__(primary_entries)
            self._all_entries = all_entries

        def all_entries(self) -> list[dict]:
            return list(self._all_entries)

    root_agent = {
        "id": "root-agent",
        "kind": "message",
        "loop_name": "root",
        "message": {
            "role": "assistant",
            "tool_calls": [
                {
                    "id": "fork-1",
                    "function": {
                        "name": "Agent",
                        "arguments": '{"description":"执行想定生成子技能"}',
                    },
                }
            ],
        },
    }
    child_pause_turn = {
        "id": "child-ask",
        "kind": "message",
        "loop_name": "agent:child",
        "parent_id": "root-agent",
        "message": {
            "role": "assistant",
            "_parent_fork_tool_call_id": "fork-1",
            "tool_calls": [
                {
                    "id": "ask-1",
                    "function": {"name": "AskUserQuestion", "arguments": "{}"},
                }
            ],
        },
    }
    child_pause_result = {
        "id": "ask-result",
        "kind": "message",
        "loop_name": "agent:child",
        "parent_id": "child-ask",
        "message": {"role": "tool", "tool_call_id": "ask-1", "content": '{"status":"awaiting_answer"}'},
    }
    child_pause = {
        "id": "pause-1",
        "kind": "child_pause",
        "loop_name": "root",
        "parent_id": "ask-result",
        "data": {
            "parent_fork_tool_call_id": "fork-1",
            "pause_tool_data": {
                "name": "AskUserQuestion",
                "tool_call_id": "ask-1",
                "arguments": {},
                "source_loop": {"name": "agent:child", "description": "执行想定生成子技能"},
            },
        },
    }
    answer = {
        "id": "answer-1",
        "kind": "ask_user_answer",
        "loop_name": "root",
        "parent_id": "pause-1",
        "data": {"tool_call_id": "ask-1", "answer": "确认"},
    }
    resumed_child = {
        "id": "child-create",
        "kind": "message",
        "loop_name": "agent:child",
        "parent_id": "answer-1",
        "message": {
            "role": "assistant",
            "_parent_fork_tool_call_id": "fork-1",
            "tool_calls": [
                {
                    "id": "create-1",
                    "function": {"name": "create_scenario", "arguments": "{}"},
                }
            ],
        },
    }
    resumed_result = {
        "id": "create-result",
        "kind": "message",
        "loop_name": "agent:child",
        "parent_id": "child-create",
        "message": {"role": "tool", "tool_call_id": "create-1", "content": '{"status":"success"}'},
    }
    root_continues = {
        "id": "root-continues",
        "kind": "message",
        "loop_name": "root",
        "parent_id": "answer-1",
        "message": {"role": "assistant", "content": "继续主流程"},
    }
    history = BranchingHistoryStore(
        [
            root_agent,
            child_pause_turn,
            child_pause_result,
            child_pause,
            answer,
            resumed_child,
            resumed_result,
            root_continues,
        ],
        [root_agent, child_pause_turn, child_pause_result, child_pause, answer, root_continues],
    )

    turns = ProjectionBuilder().from_history(history)

    child_tools = [
        tool.tool_name
        for turn in turns
        if turn.loop_id == "agent:child"
        for tool in turn.tool_calls
    ]
    assert child_tools == ["AskUserQuestion", "create_scenario"]


def test_projection_builder_from_history_reconstructs_plan_status_entries() -> None:
    history = FakeHistoryStore(
        [{"id": "ps1", "kind": "plan_status", "loop_name": "root", "data": {"plan_yaml": "title: demo", "statuses": {"1": "done"}}}]
    )

    turns = ProjectionBuilder().from_history(history)

    assert len(turns) == 1
    assert turns[0].blocks[0].type == "plan_status"
    assert turns[0].blocks[0].content == {"plan_yaml": "title: demo", "statuses": {"1": "done"}}


def test_projection_builder_from_history_reconstructs_ask_user_answer_entries() -> None:
    history = FakeHistoryStore(
        [{"id": "ask1", "kind": "ask_user_answer", "loop_name": "root", "data": {"tool_call_id": "tc-ask", "selections": {"0": [1]}, "custom": {"1": "其他"}}}]
    )

    turns = ProjectionBuilder().from_history(history)

    assert len(turns) == 1
    block = turns[0].blocks[0]
    assert block.type == "ask_user_answer"
    assert block.tool_call_id == "tc-ask"
    assert block.content == {"tool_call_id": "tc-ask", "selections": {"0": [1]}, "custom": {"1": "其他"}}


def test_projection_builder_from_history_keeps_answer_timestamp() -> None:
    """回答标记也是消息列表里的一条**用户**发言，历史里记着它的时间，别在这一步丢掉。

    丢了的话下游（长会话目录、时间线）只剩 null——而这条发言在界面上就是一条用户消息。
    """
    history = FakeHistoryStore(
        [
            {
                "id": "ask1",
                "kind": "ask_user_answer",
                "loop_name": "root",
                "timestamp": "2026-09-14T10:05:00Z",
                "data": {"tool_call_id": "tc-ask", "answer": "用 B 方案"},
            }
        ]
    )

    turns = ProjectionBuilder().from_history(history)

    assert turns[0].started_at == "2026-09-14T10:05:00Z"


def test_projection_builder_from_history_keeps_assistant_messages_as_distinct_turns() -> None:
    history = FakeHistoryStore(
        [
            {"id": "a1", "kind": "message", "loop_name": "root", "message": {"role": "assistant", "content": "first"}},
            {"id": "a2", "kind": "message", "loop_name": "root", "message": {"role": "assistant", "content": "second"}},
        ]
    )

    turns = ProjectionBuilder().from_history(history)

    assert [turn.turn_id for turn in turns] == ["a1", "a2"]
    assert [turn.blocks[0].content for turn in turns] == ["first", "second"]


def test_projection_builder_from_history_drops_stale_memory_refs_after_failed_run() -> None:
    history = FakeHistoryStore(
        [
            {"id": "u1", "kind": "message", "loop_name": "root", "message": {"role": "user", "content": "第一次尝试"}},
            {"id": "m1", "kind": "memory_inject", "loop_name": "root", "data": {"turn_id": "failed-turn", "memory_refs": [{"id": 1, "content_preview": "旧经验", "skill_name": None}]}},
            {"id": "u2", "kind": "message", "loop_name": "root", "message": {"role": "user", "content": "重新来"}},
            {"id": "a2", "kind": "message", "loop_name": "root", "message": {"role": "assistant", "content": "新的回复"}},
        ]
    )

    turns = ProjectionBuilder().from_history(history)
    assistant_turns = [turn for turn in turns if turn.role == "assistant"]
    assert len(assistant_turns) == 1
    assert assistant_turns[0].turn_id == "a2"
    assert assistant_turns[0].memory_refs is None


def test_projection_builder_streaming_and_history_final_state_match() -> None:
    builder = ProjectionBuilder()
    streamed = [
        builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1})),
        builder.on_event(event("llm:thinking:delta", seconds=1, payload={"loop_name": "root", "content": "思考"})),
        builder.on_event(event("llm:content:delta", seconds=2, payload={"loop_name": "root", "content": "结果"})),
        builder.on_event(
            event(
                "llm:response:done",
                seconds=3,
                payload={
                    "loop_name": "root",
                    "tool_calls": [
                        {"id": "call_1", "function": {"name": "Bash", "arguments": '{"command":"pwd","description":"输出当前目录"}'}}
                    ],
                },
            )
        ),
        builder.on_event(event("tool:result:done", seconds=4, payload={"loop_name": "root", "tool_call_id": "call_1", "content": "ok"})),
    ]
    final_streamed = streamed[-1]
    assert isinstance(final_streamed, TurnProjection)

    history = FakeHistoryStore(
        [
            {
                "id": "a1",
                "kind": "message",
                "loop_name": "root",
                "message": {
                    "role": "assistant",
                    "content": "结果",
                    "_blocks": [
                        {"type": "thinking", "thinking": "思考"},
                        {"type": "text", "text": "结果"},
                        {"type": "tool_call", "id": "call_1", "name": "Bash", "arguments": '{"command":"pwd","description":"输出当前目录"}'},
                    ],
                    "tool_calls": [
                        {"id": "call_1", "function": {"name": "Bash", "arguments": '{"command":"pwd","description":"输出当前目录"}'}}
                    ],
                },
            },
            {"id": "t1", "kind": "message", "loop_name": "root", "message": {"role": "tool", "tool_call_id": "call_1", "content": "ok"}},
        ]
    )

    historical = ProjectionBuilder().from_history(history)[0]

    assert strip_turn(final_streamed) == strip_turn(historical)


def test_update_plan_streaming_and_history_final_state_match() -> None:
    arguments = (
        '{"explanation":"开始实现",'
        '"plan":[{"step":"实现后端","status":"in_progress"},'
        '{"step":"接入前端","status":"pending"}]}'
    )
    builder = ProjectionBuilder()
    builder.on_event(
        event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1})
    )
    builder.on_event(
        event(
            "llm:response:done",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_calls": [
                    {
                        "id": "plan-1",
                        "function": {
                            "name": "update_plan",
                            "arguments": arguments,
                        },
                    }
                ],
            },
        )
    )
    streamed = builder.on_event(
        event(
            "tool:result:done",
            seconds=2,
            payload={
                "loop_name": "root",
                "tool_call_id": "plan-1",
                "content": "Plan updated",
            },
        )
    )
    assert isinstance(streamed, TurnProjection)

    historical = ProjectionBuilder().from_history(
        FakeHistoryStore(
            [
                {
                    "id": "a1",
                    "kind": "message",
                    "loop_name": "root",
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [
                            {
                                "id": "plan-1",
                                "function": {
                                    "name": "update_plan",
                                    "arguments": arguments,
                                },
                            }
                        ],
                    },
                },
                {
                    "id": "t1",
                    "kind": "message",
                    "loop_name": "root",
                    "message": {
                        "role": "tool",
                        "tool_call_id": "plan-1",
                        "content": "Plan updated",
                    },
                },
            ]
        )
    )[0]

    assert strip_turn(streamed) == strip_turn(historical)


@pytest.mark.parametrize("task,status", [
    ({"status": "completed", "exit_code": 0}, "done"),
    ({"status": "failed", "exit_code": 1}, "error"),
    ({"status": "cancelled"}, "error"),
    ({"status": "lost"}, "error"),
    ({"exit_code": 2}, "error"),
], ids=["success", "failed", "cancelled", "lost", "nonzero"])
def test_background_completion_preserves_outcome(task, status):
    projection = ProjectionBuilder().on_event(event(
        "bg:tasks_completed", seconds=0, payload={"tasks": [task]},
    ))
    assert isinstance(projection, TurnProjection)
    assert projection.blocks[0].content["status"] == status
