from __future__ import annotations

from blade_agent.host.projections import PatchEnvelope, ProjectionBuilder, TurnProjection

from tests.projection_fixtures import FakeHistoryStore, event, strip_turn


def _pause_payload() -> dict[str, object]:
    return {
        "name": "builtin:AskUserQuestion",
        "tool_call_id": "ask-1",
        "parent_fork_tool_call_id": "fork-1",
        "arguments": {"questions": [{"question": "订单编号是什么？"}]},
        "source_loop": {"name": "agent:child", "description": "检查订单"},
    }


def _root_pause_payload() -> dict[str, object]:
    return {
        "name": "builtin:AskUserQuestion",
        "tool_call_id": "ask-root-1",
        "arguments": {"questions": [{"question": "订单编号是什么？"}]},
    }


def test_completed_response_builds_text_without_token_deltas() -> None:
    builder = ProjectionBuilder()

    builder.on_event(
        event("loop:turn", seconds=0, payload={"loop_name": "root", "turn_id": "lite"})
    )
    completed = builder.on_event(
        event(
            "llm:response:done",
            seconds=1,
            payload={"loop_name": "root", "content": "一次性完整回复", "tool_calls": []},
        )
    )

    assert isinstance(completed, TurnProjection)
    assert completed.status == "completed"
    assert [(block.type, block.content) for block in completed.blocks] == [
        ("text", "一次性完整回复")
    ]


def test_completed_response_preserves_streamed_block_order() -> None:
    builder = ProjectionBuilder()

    builder.on_event(
        event("loop:turn", seconds=0, payload={"loop_name": "root", "turn_id": "ordered"})
    )
    builder.on_event(
        event(
            "llm:content:delta",
            seconds=1,
            payload={"loop_name": "root", "content": "前半段"},
        )
    )
    builder.on_event(
        event(
            "llm:thinking:delta",
            seconds=2,
            payload={"loop_name": "root", "content": "中间思考"},
        )
    )
    builder.on_event(
        event(
            "llm:content:delta",
            seconds=3,
            payload={"loop_name": "root", "content": "后半段"},
        )
    )
    completed = builder.on_event(
        event(
            "llm:response:done",
            seconds=4,
            payload={"loop_name": "root", "content": "前半段后半段", "tool_calls": []},
        )
    )

    assert isinstance(completed, TurnProjection)
    assert [(block.type, block.content) for block in completed.blocks] == [
        ("text", "前半段"),
        ("thinking", "中间思考"),
        ("text", "后半段"),
    ]


def test_streaming_root_ask_user_pause_sets_awaiting_answer() -> None:
    builder = ProjectionBuilder()
    pause_payload = _root_pause_payload()

    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    builder.on_event(
        event(
            "llm:response:done",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_calls": [
                    {
                        "id": "ask-root-1",
                        "function": {
                            "name": "AskUserQuestion",
                            "arguments": '{"questions":[{"question":"订单编号是什么？"}]}',
                        },
                    }
                ],
            },
        )
    )

    paused = builder.on_event(
        event(
            "chat:end",
            seconds=2,
            payload={"loop_name": "root", "status": "paused", "pause_tool_data": pause_payload},
        )
    )

    assert isinstance(paused, TurnProjection)
    assert paused.status == "completed"
    assert paused.tool_calls[0].status == "awaiting_answer"
    assert paused.tool_calls[0].tool_name == "AskUserQuestion"
    assert paused.tool_calls[0].arguments == '{"questions": [{"question": "订单编号是什么？"}]}'
    assert paused.tool_calls[0].result == '{"questions": [{"question": "订单编号是什么？"}]}'


def test_root_ask_user_answer_clears_awaiting_answer() -> None:
    builder = ProjectionBuilder()
    pause_payload = _root_pause_payload()

    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    builder.on_event(
        event(
            "llm:response:done",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_calls": [
                    {
                        "id": "ask-root-1",
                        "function": {
                            "name": "AskUserQuestion",
                            "arguments": '{"questions":[{"question":"订单编号是什么？"}]}',
                        },
                    }
                ],
            },
        )
    )
    builder.on_event(
        event(
            "chat:end",
            seconds=2,
            payload={"loop_name": "root", "status": "paused", "pause_tool_data": pause_payload},
        )
    )

    answered = builder.on_event(
        event(
            "loop:ask_user_answer",
            seconds=3,
            payload={"loop_name": "root", "tool_call_id": "ask-root-1"},
        )
    )

    assert isinstance(answered, TurnProjection)
    assert answered.tool_calls[0].status == "done"
    assert answered.tool_calls[0].result is None
    assert answered.tool_calls[0].arguments == '{"questions":[{"question":"订单编号是什么？"}]}'
    assert next(block for block in answered.blocks if block.type == "tool_use").content == answered.tool_calls[0].arguments
    assert next(block for block in answered.blocks if block.type == "tool_result").content == answered.tool_calls[0].arguments


def test_projection_builder_streaming_child_pause_matches_history() -> None:
    builder = ProjectionBuilder()
    pause_payload = _pause_payload()
    streamed = [
        builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1})),
        builder.on_event(
            event(
                "llm:response:done",
                seconds=1,
                payload={
                    "loop_name": "root",
                    "tool_calls": [{"id": "fork-1", "function": {"name": "fork:Agent", "arguments": '{"description":"检查订单"}'}}],
                },
            )
        ),
        builder.on_event(event("loop:turn", seconds=2, payload={"loop_name": "agent:child", "turn": 1})),
        builder.on_event(
            event(
                "llm:response:done",
                seconds=3,
                payload={
                    "loop_name": "agent:child",
                    "tool_calls": [{"id": "ask-1", "function": {"name": "AskUserQuestion", "arguments": '{"questions":[{"question":"订单编号是什么？"}]}'}}],
                },
            )
        ),
        builder.on_event(
            event("tool:result:done", seconds=4, payload={"loop_name": "agent:child", "tool_call_id": "ask-1", "content": '{"questions":[{"question":"订单编号是什么？"}]}'})
        ),
        builder.on_event(
            event(
                "loop:child_pause",
                seconds=5,
                payload={
                    "loop_name": "agent:child",
                    "child_loop_name": "agent:child",
                    "child_pause_tool_call_id": "ask-1",
                    "parent_loop_name": "root",
                    "parent_fork_tool_call_id": "fork-1",
                    "description": "检查订单",
                    "pause_tool_data": pause_payload,
                },
            )
        ),
        builder.on_event(event("agent:end", seconds=6, payload={"loop_name": "agent:child", "description": "检查订单", "ok": True})),
        builder.on_event(event("chat:end", seconds=7, payload={"loop_name": "root", "status": "paused", "pause_tool_data": pause_payload})),
    ]

    streamed_child = streamed[6]
    streamed_root = streamed[7]
    assert isinstance(streamed_child, TurnProjection)
    assert isinstance(streamed_root, TurnProjection)
    assert streamed_root.status == "completed"
    assert streamed_child.tool_calls[0].status == "awaiting_answer"
    assert streamed_root.tool_calls[0].status == "awaiting_answer"

    history = FakeHistoryStore(
        [
            {
                "id": "root1",
                "kind": "message",
                "loop_name": "root",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{"id": "fork-1", "function": {"name": "fork:Agent", "arguments": '{"description":"检查订单"}'}}],
                },
            },
            {
                "id": "child1",
                "kind": "message",
                "loop_name": "agent:child",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{"id": "ask-1", "function": {"name": "AskUserQuestion", "arguments": '{"questions":[{"question":"订单编号是什么？"}]}'}}],
                },
            },
            {
                "id": "cp1",
                "kind": "child_pause",
                "loop_name": "root",
                "data": {
                    "child_loop_name": "agent:child",
                    "child_pause_tool_call_id": "ask-1",
                    "parent_fork_tool_call_id": "fork-1",
                    "source_loop": {"name": "agent:child", "description": "检查订单"},
                    "pause_tool_data": pause_payload,
                },
            },
        ]
    )
    history_turns = ProjectionBuilder().from_history(history)
    history_root = next(turn for turn in history_turns if turn.loop_id == "root")
    history_child = next(turn for turn in history_turns if turn.loop_id == "agent:child")

    assert streamed_child.tool_calls[0].status == history_child.tool_calls[0].status
    assert streamed_child.tool_calls[0].result == history_child.tool_calls[0].result
    assert streamed_root.tool_calls[0].status == history_root.tool_calls[0].status
    assert streamed_root.tool_calls[0].pending_question_ref == history_root.tool_calls[0].pending_question_ref


def test_streaming_ask_user_answer_emits_parent_clear() -> None:
    builder = ProjectionBuilder()
    pause_payload = _pause_payload()
    streamed = [
        builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1})),
        builder.on_event(
            event(
                "llm:response:done",
                seconds=1,
                payload={
                    "loop_name": "root",
                    "tool_calls": [{"id": "fork-1", "function": {"name": "fork:Agent", "arguments": '{"description":"检查订单"}'}}],
                },
            )
        ),
        builder.on_event(event("loop:turn", seconds=2, payload={"loop_name": "agent:child", "turn": 1})),
        builder.on_event(
            event(
                "llm:response:done",
                seconds=3,
                payload={
                    "loop_name": "agent:child",
                    "tool_calls": [{"id": "ask-1", "function": {"name": "AskUserQuestion", "arguments": '{"questions":[{"question":"订单编号是什么？"}]}'}}],
                },
            )
        ),
        builder.on_event(
            event("tool:result:done", seconds=4, payload={"loop_name": "agent:child", "tool_call_id": "ask-1", "content": '{"questions":[{"question":"订单编号是什么？"}]}'})
        ),
        builder.on_event(
            event(
                "loop:child_pause",
                seconds=5,
                payload={
                    "loop_name": "agent:child",
                    "child_loop_name": "agent:child",
                    "child_pause_tool_call_id": "ask-1",
                    "parent_loop_name": "root",
                    "parent_fork_tool_call_id": "fork-1",
                    "description": "检查订单",
                    "pause_tool_data": pause_payload,
                },
            )
        ),
        builder.on_event(event("agent:end", seconds=6, payload={"loop_name": "agent:child", "description": "检查订单", "ok": True})),
        builder.on_event(event("chat:end", seconds=7, payload={"loop_name": "root", "status": "paused", "pause_tool_data": pause_payload})),
        builder.on_event(event("loop:ask_user_answer", seconds=8, payload={"loop_name": "agent:child", "tool_call_id": "ask-1"})),
    ]

    cleared = streamed[-1]
    assert isinstance(cleared, list)
    assert len(cleared) == 2
    cleared_child, cleared_parent = cleared
    assert isinstance(cleared_child, TurnProjection)
    assert isinstance(cleared_parent, TurnProjection)
    assert cleared_child.tool_calls[0].status == "done"
    assert cleared_parent.tool_calls[0].status == "done"
    assert cleared_parent.tool_calls[0].pending_question_ref is None
    assert "ask-1" not in builder._pending_child_pauses

    history = FakeHistoryStore(
        [
            {
                "id": "root1",
                "kind": "message",
                "loop_name": "root",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{"id": "fork-1", "function": {"name": "fork:Agent", "arguments": '{"description":"检查订单"}'}}],
                },
            },
            {
                "id": "child1",
                "kind": "message",
                "loop_name": "agent:child",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{"id": "ask-1", "function": {"name": "AskUserQuestion", "arguments": '{"questions":[{"question":"订单编号是什么？"}]}'}}],
                },
            },
            {
                "id": "cp1",
                "kind": "child_pause",
                "loop_name": "root",
                "data": {
                    "child_loop_name": "agent:child",
                    "child_pause_tool_call_id": "ask-1",
                    "parent_fork_tool_call_id": "fork-1",
                    "source_loop": {"name": "agent:child", "description": "检查订单"},
                    "pause_tool_data": pause_payload,
                },
            },
            {"id": "answer1", "kind": "ask_user_answer", "loop_name": "agent:child", "data": {"tool_call_id": "ask-1", "answer": "A-001"}},
        ]
    )
    history_turns = ProjectionBuilder().from_history(history)
    history_child = next(turn for turn in history_turns if turn.loop_id == "agent:child")
    history_parent = next(turn for turn in history_turns if turn.loop_id == "root")
    assert cleared_child.tool_calls[0].status == history_child.tool_calls[0].status
    assert cleared_child.tool_calls[0].result == history_child.tool_calls[0].result
    assert cleared_parent.tool_calls[0].status == history_parent.tool_calls[0].status
    assert (
        cleared_parent.tool_calls[0].pending_question_ref
        == history_parent.tool_calls[0].pending_question_ref
    )


def test_streaming_repeated_child_pause_marks_parent_awaiting() -> None:
    builder = ProjectionBuilder()
    first_pause_payload = _pause_payload()
    second_pause_payload = {
        **_pause_payload(),
        "tool_call_id": "ask-2",
        "arguments": {"questions": [{"question": "发票抬头是什么？"}]},
    }

    builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    builder.on_event(
        event(
            "llm:response:done",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_calls": [{"id": "fork-1", "function": {"name": "fork:Agent", "arguments": '{"description":"检查订单"}'}}],
            },
        )
    )
    builder.on_event(event("loop:turn", seconds=2, payload={"loop_name": "agent:child", "turn": 1}))
    builder.on_event(
        event(
            "llm:response:done",
            seconds=3,
            payload={
                "loop_name": "agent:child",
                "tool_calls": [{"id": "ask-1", "function": {"name": "AskUserQuestion", "arguments": '{"questions":[{"question":"订单编号是什么？"}]}'}}],
            },
        )
    )
    builder.on_event(
        event("tool:result:done", seconds=4, payload={"loop_name": "agent:child", "tool_call_id": "ask-1", "content": '{"questions":[{"question":"订单编号是什么？"}]}'})
    )
    builder.on_event(
        event(
            "loop:child_pause",
            seconds=5,
            payload={
                "loop_name": "agent:child",
                "child_loop_name": "agent:child",
                "child_pause_tool_call_id": "ask-1",
                "parent_loop_name": "root",
                "parent_fork_tool_call_id": "fork-1",
                "description": "检查订单",
                "pause_tool_data": first_pause_payload,
            },
        )
    )
    builder.on_event(event("agent:end", seconds=6, payload={"loop_name": "agent:child", "description": "检查订单", "ok": True}))
    builder.on_event(event("chat:end", seconds=7, payload={"loop_name": "root", "status": "paused", "pause_tool_data": first_pause_payload}))
    builder.on_event(event("loop:ask_user_answer", seconds=8, payload={"loop_name": "agent:child", "tool_call_id": "ask-1"}))
    builder.on_event(event("loop:turn", seconds=9, payload={"loop_name": "agent:child", "turn": 2}))
    builder.on_event(
        event(
            "llm:response:done",
            seconds=10,
            payload={
                "loop_name": "agent:child",
                "tool_calls": [{"id": "ask-2", "function": {"name": "AskUserQuestion", "arguments": '{"questions":[{"question":"发票抬头是什么？"}]}'}}],
            },
        )
    )
    builder.on_event(
        event("tool:result:done", seconds=11, payload={"loop_name": "agent:child", "tool_call_id": "ask-2", "content": '{"questions":[{"question":"发票抬头是什么？"}]}'})
    )
    repeated_pause = builder.on_event(
        event(
            "loop:child_pause",
            seconds=12,
            payload={
                "loop_name": "agent:child",
                "child_loop_name": "agent:child",
                "child_pause_tool_call_id": "ask-2",
                "parent_loop_name": "root",
                "parent_fork_tool_call_id": "fork-1",
                "description": "检查订单",
                "pause_tool_data": second_pause_payload,
            },
        )
    )

    assert isinstance(repeated_pause, list)
    assert len(repeated_pause) == 2
    repeated_child, repeated_parent = repeated_pause
    assert isinstance(repeated_child, PatchEnvelope)
    assert isinstance(repeated_parent, TurnProjection)
    assert repeated_child.loop_id == "agent:child"
    repeated_child_turn = repeated_child.data["turn"]
    assert repeated_child_turn is not None
    assert repeated_child_turn["tool_calls"][0]["id"] == "ask-2"
    assert repeated_child_turn["tool_calls"][0]["status"] == "awaiting_answer"
    assert repeated_parent.tool_calls[0].status == "awaiting_answer"
    assert repeated_parent.tool_calls[0].pending_question_ref is not None
    assert repeated_parent.tool_calls[0].pending_question_ref.child_tool_call_id == "ask-2"
    assert builder._pending_child_pauses["ask-2"]["parent_tool_call_id"] == "fork-1"

    history = FakeHistoryStore(
        [
            {
                "id": "root1",
                "kind": "message",
                "loop_name": "root",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{"id": "fork-1", "function": {"name": "fork:Agent", "arguments": '{"description":"检查订单"}'}}],
                },
            },
            {
                "id": "child1",
                "kind": "message",
                "loop_name": "agent:child",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{"id": "ask-1", "function": {"name": "AskUserQuestion", "arguments": '{"questions":[{"question":"订单编号是什么？"}]}'}}],
                },
            },
            {
                "id": "cp1",
                "kind": "child_pause",
                "loop_name": "root",
                "data": {
                    "child_loop_name": "agent:child",
                    "child_pause_tool_call_id": "ask-1",
                    "parent_fork_tool_call_id": "fork-1",
                    "source_loop": {"name": "agent:child", "description": "检查订单"},
                    "pause_tool_data": first_pause_payload,
                },
            },
            {"id": "answer1", "kind": "ask_user_answer", "loop_name": "agent:child", "data": {"tool_call_id": "ask-1", "answer": "A-001"}},
            {
                "id": "child2",
                "kind": "message",
                "loop_name": "agent:child",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{"id": "ask-2", "function": {"name": "AskUserQuestion", "arguments": '{"questions":[{"question":"发票抬头是什么？"}]}'}}],
                },
            },
            {
                "id": "cp2",
                "kind": "child_pause",
                "loop_name": "root",
                "data": {
                    "child_loop_name": "agent:child",
                    "child_pause_tool_call_id": "ask-2",
                    "parent_fork_tool_call_id": "fork-1",
                    "source_loop": {"name": "agent:child", "description": "检查订单"},
                    "pause_tool_data": second_pause_payload,
                },
            },
        ]
    )
    history_turns = ProjectionBuilder().from_history(history)
    history_child = next(
        turn
        for turn in history_turns
        if turn.loop_id == "agent:child" and turn.tool_calls and turn.tool_calls[0].id == "ask-2"
    )
    history_parent = next(turn for turn in history_turns if turn.loop_id == "root")

    assert repeated_child_turn["tool_calls"][0]["status"] == history_child.tool_calls[0].status
    assert repeated_child_turn["tool_calls"][0]["result"] == history_child.tool_calls[0].result
    assert repeated_parent.tool_calls[0].status == history_parent.tool_calls[0].status
    assert repeated_parent.tool_calls[0].pending_question_ref == history_parent.tool_calls[0].pending_question_ref


def test_projection_builder_stream_drops_stale_memory_refs_after_failed_run() -> None:
    builder = ProjectionBuilder()

    assert builder.on_event(
        event(
            "memory:inject:done",
            seconds=0,
            payload={"loop_name": "root", "turn_id": "stale-turn", "memory_refs": [{"id": 1, "content_preview": "旧经验", "skill_name": None}]},
        )
    ) is None
    assert builder.on_event(event("chat:end", seconds=1, payload={"loop_name": "root", "status": "failed"})) is None

    start = builder.on_event(event("loop:turn", seconds=2, payload={"loop_name": "root", "turn_id": "fresh-turn"}))
    assert isinstance(start, TurnProjection)
    assert start.turn_id == "fresh-turn"
    assert start.memory_refs is None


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
                payload={"loop_name": "root", "tool_calls": [{"id": "call_1", "function": {"name": "Bash", "arguments": '{"command":"pwd","description":"输出当前目录"}'}}]},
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
                    "tool_calls": [{"id": "call_1", "function": {"name": "Bash", "arguments": '{"command":"pwd","description":"输出当前目录"}'}}],
                },
            },
            {"id": "t1", "kind": "message", "loop_name": "root", "message": {"role": "tool", "tool_call_id": "call_1", "content": "ok"}},
        ]
    )

    historical = ProjectionBuilder().from_history(history)[0]
    assert strip_turn(final_streamed) == strip_turn(historical)


def test_projection_builder_response_done_removes_patched_stream_text() -> None:
    builder = ProjectionBuilder()
    builder.on_event(
        event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1})
    )
    builder.on_event(
        event(
            "llm:content:delta",
            seconds=1,
            payload={"loop_name": "root", "content": "<tool_call>raw</tool_call>"},
        )
    )
    final = builder.on_event(
        event(
            "llm:response:done",
            seconds=2,
            payload={
                "loop_name": "root",
                "content": "",
                "tool_calls": [
                    {
                        "id": "patched-tool",
                        "function": {"name": "Write", "arguments": "{}"},
                    }
                ],
            },
        )
    )

    assert isinstance(final, PatchEnvelope)
    assert [block["type"] for block in final.data["turn"]["blocks"]] == ["tool_use"]


def test_projection_builder_response_done_applies_patched_block_order() -> None:
    builder = ProjectionBuilder()
    builder.on_event(
        event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1})
    )
    builder.on_event(
        event(
            "llm:content:delta",
            seconds=1,
            payload={
                "loop_name": "root",
                "content": "开始<tool_call>raw</tool_call>完成后",
            },
        )
    )
    final = builder.on_event(
        event(
            "llm:response:done",
            seconds=2,
            payload={
                "loop_name": "root",
                "content": "开始完成后",
                "tool_calls": [
                    {
                        "id": "patched-tool",
                        "function": {"name": "Write", "arguments": "{}"},
                    }
                ],
                "response_blocks": [
                    {"type": "text", "text": "开始"},
                    {
                        "type": "tool_call",
                        "id": "patched-tool",
                        "name": "Write",
                        "arguments": "{}",
                    },
                    {"type": "text", "text": "完成后"},
                ],
            },
        )
    )

    assert isinstance(final, PatchEnvelope)
    blocks = final.data["turn"]["blocks"]
    assert [block["type"] for block in blocks] == ["text", "tool_use", "text"]
    assert [block["content"] for block in blocks] == ["开始", "{}", "完成后"]
