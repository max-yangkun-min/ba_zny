from __future__ import annotations

from blade_agent.host.projections import ProjectionBuilder
from blade_agent.host.projections._child_pause import apply_child_pause, clear_child_pause
from blade_agent.host.projections.types import ContentBlock, ToolCallProjection, TurnProjection
from tests.projection_fixtures import FakeHistoryStore


def _assistant_turn(turn_id: str, loop_id: str) -> TurnProjection:
    return TurnProjection(
        id=turn_id,
        sequence=1,
        turn_id=turn_id,
        loop_id=loop_id,
        role="assistant",
        status="completed",
        blocks=[],
        tool_calls=[],
    )


def test_apply_child_pause_and_clear_child_pause_update_parent_and_child_turns() -> None:
    parent_turn = _assistant_turn("root-turn", "root")
    child_turn = _assistant_turn("child-turn", "agent:child")
    pending_child_pauses: dict[str, dict[str, str]] = {}
    pause_payload = {
        "name": "builtin:AskUserQuestion",
        "tool_call_id": "ask-1",
        "arguments": {"questions": [{"question": "订单编号是什么？"}]},
        "source_loop": {"name": "agent:child", "description": "检查订单"},
    }

    apply_child_pause(
        parent_turn=parent_turn,
        child_turn=child_turn,
        parent_loop_name="root",
        parent_tool_call_id="fork-1",
        pause_payload=pause_payload,
        display_name_resolver=lambda name: name,
        pending_child_pauses=pending_child_pauses,
    )

    assert pending_child_pauses["ask-1"]["parent_tool_call_id"] == "fork-1"
    assert parent_turn.tool_calls[0].status == "awaiting_answer"
    assert parent_turn.tool_calls[0].pending_question_ref is not None
    assert parent_turn.tool_calls[0].pending_question_ref.child_tool_call_id == "ask-1"
    assert child_turn.tool_calls[0].status == "awaiting_answer"
    assert child_turn.tool_calls[0].result is not None
    assert '"loop_name": "agent:child"' in child_turn.tool_calls[0].result

    clear_child_pause(
        answer_tool_call_id="ask-1",
        pending_child_pauses=pending_child_pauses,
        parent_turn_lookup=lambda loop_id: parent_turn if loop_id == "root" else None,
        child_turn_lookup=lambda loop_id: child_turn if loop_id == "agent:child" else None,
    )

    assert pending_child_pauses == {}
    assert parent_turn.tool_calls[0].status == "done"
    assert parent_turn.tool_calls[0].pending_question_ref is None
    assert child_turn.tool_calls[0].status == "done"


def test_child_pause_preserves_model_call_and_restores_json_after_answer() -> None:
    parent_turn = _assistant_turn("root-turn", "root")
    child_turn = _assistant_turn("child-turn", "agent:child")
    original = '{"questions":[{"question":"订单编号是什么？","options":[{"label":"确认"}]}]}'
    child_turn.tool_calls = [
        ToolCallProjection(
            id="ask-1", tool_name="AskUserQuestion", display_name="向用户提问",
            arguments=original, status="done",
        )
    ]
    child_turn.blocks = [
        ContentBlock(
            type="tool_use", tool_call_id="ask-1", tool_name="AskUserQuestion",
            display_name="向用户提问", content=original,
        ),
        ContentBlock(type="tool_result", tool_call_id="ask-1", content=original),
    ]
    pending: dict[str, dict[str, str]] = {}
    apply_child_pause(
        parent_turn=parent_turn,
        child_turn=child_turn,
        parent_loop_name="root",
        parent_tool_call_id="fork-1",
        pause_payload={
            "name": "builtin:AskUserQuestion",
            "tool_call_id": "ask-1",
            "arguments": {"questions": [{"question": "暂停数据不应覆盖模型参数"}]},
            "source_loop": {"name": "agent:child", "description": "检查订单"},
        },
        display_name_resolver=lambda name: "解析:" + name,
        pending_child_pauses=pending,
    )

    call = child_turn.tool_calls[0]
    assert (call.tool_name, call.display_name, call.status) == (
        "AskUserQuestion", "向用户提问", "awaiting_answer",
    )
    assert call.arguments == '{"questions": [{"question": "订单编号是什么？", "options": [{"label": "确认"}]}]}'
    assert child_turn.blocks[0].content == call.arguments
    assert child_turn.blocks[0].tool_name == "AskUserQuestion"
    assert child_turn.blocks[0].display_name == "向用户提问"
    assert isinstance(call.result, str) and '"source_loop":' in call.result

    clear_child_pause(
        answer_tool_call_id="ask-1",
        pending_child_pauses=pending,
        parent_turn_lookup=lambda _: parent_turn,
        child_turn_lookup=lambda _: child_turn,
    )
    assert parent_turn.tool_calls[0].status == "done"
    assert (call := child_turn.tool_calls[0]).status == "done"
    assert call.arguments == original
    assert call.result is None
    assert child_turn.blocks[0].content == original
    assert child_turn.blocks[1].content == '{"questions":[{"question":"暂停数据不应覆盖模型参数"}],"source_loop":{"loop_name":"agent:child","description":"检查订单"}}'


def test_clear_child_pause_matches_by_tool_call_id_without_cross_talk() -> None:
    parent_a = _assistant_turn("root-a", "root-a")
    child_a = _assistant_turn("child-a", "agent:a")
    parent_b = _assistant_turn("root-b", "root-b")
    child_b = _assistant_turn("child-b", "agent:b")
    pending_child_pauses: dict[str, dict[str, str]] = {}

    apply_child_pause(
        parent_turn=parent_a,
        child_turn=child_a,
        parent_loop_name="root-a",
        parent_tool_call_id="fork-a",
        pause_payload={
            "name": "builtin:AskUserQuestion",
            "tool_call_id": "ask-a",
            "arguments": {"questions": [{"question": "A"}]},
            "source_loop": {"name": "agent:a", "description": "A"},
        },
        display_name_resolver=lambda name: name,
        pending_child_pauses=pending_child_pauses,
    )
    apply_child_pause(
        parent_turn=parent_b,
        child_turn=child_b,
        parent_loop_name="root-b",
        parent_tool_call_id="fork-b",
        pause_payload={
            "name": "builtin:AskUserQuestion",
            "tool_call_id": "ask-b",
            "arguments": {"questions": [{"question": "B"}]},
            "source_loop": {"name": "agent:b", "description": "B"},
        },
        display_name_resolver=lambda name: name,
        pending_child_pauses=pending_child_pauses,
    )

    clear_child_pause(
        answer_tool_call_id="ask-a",
        pending_child_pauses=pending_child_pauses,
        parent_turn_lookup=lambda loop_id: parent_a if loop_id == "root-a" else parent_b,
        child_turn_lookup=lambda loop_id: child_a if loop_id == "agent:a" else child_b,
    )

    assert "ask-a" not in pending_child_pauses
    assert "ask-b" in pending_child_pauses
    assert child_a.tool_calls[0].status == "done"
    assert child_b.tool_calls[0].status == "awaiting_answer"


def test_projection_builder_from_history_applies_child_pause_and_clear_by_tool_call_id() -> None:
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
                    "pause_tool_data": {
                        "name": "builtin:AskUserQuestion",
                        "tool_call_id": "ask-1",
                        "arguments": {"questions": [{"question": "订单编号是什么？"}]},
                        "source_loop": {"name": "agent:child", "description": "检查订单"},
                    },
                },
            },
            {
                "id": "answer1",
                "kind": "ask_user_answer",
                "loop_name": "agent:child",
                "data": {"tool_call_id": "ask-1", "answer": "A-001"},
            },
        ]
    )

    turns = ProjectionBuilder().from_history(history)

    assert turns[0].tool_calls[0].status == "done"
    assert turns[0].tool_calls[0].pending_question_ref is None
    assert turns[1].tool_calls[0].status == "done"
    assert turns[1].tool_calls[0].tool_name == "AskUserQuestion"
    assert turns[1].tool_calls[0].arguments == '{"questions":[{"question":"订单编号是什么？"}]}'
    assert next(block for block in turns[1].blocks if block.type == "tool_use").content == turns[1].tool_calls[0].arguments
    assert next(block for block in turns[1].blocks if block.type == "tool_result").content == '{"questions":[{"question":"订单编号是什么？"}],"source_loop":{"loop_name":"agent:child","description":"检查订单"}}'


def test_projection_builder_from_history_marks_child_pause_as_awaiting_answer() -> None:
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
                    "pause_tool_data": {
                        "name": "builtin:AskUserQuestion",
                        "tool_call_id": "ask-1",
                        "arguments": {"questions": [{"question": "订单编号是什么？"}]},
                        "source_loop": {"name": "agent:child", "description": "检查订单"},
                    },
                },
            },
            {
                "id": "parent-result",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "tool", "tool_call_id": "fork-1", "content": "等待用户回答"},
            },
        ]
    )

    turns = ProjectionBuilder().from_history(history)

    assert turns[0].tool_calls[0].status == "awaiting_answer"
    assert turns[0].tool_calls[0].pending_question_ref is not None
    assert turns[0].tool_calls[0].pending_question_ref.child_tool_call_id == "ask-1"
    assert turns[1].tool_calls[0].status == "awaiting_answer"
    assert turns[1].tool_calls[0].result is not None
    assert turns[1].tool_calls[0].tool_name == "AskUserQuestion"
    assert turns[1].tool_calls[0].arguments == '{"questions": [{"question": "订单编号是什么？"}]}'


def test_projection_builder_from_history_matches_child_pause_without_cross_talk() -> None:
    history = FakeHistoryStore(
        [
            {
                "id": "root1",
                "kind": "message",
                "loop_name": "root",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {"id": "fork-1", "function": {"name": "fork:Agent", "arguments": '{"description":"A"}'}},
                        {"id": "fork-2", "function": {"name": "fork:Agent", "arguments": '{"description":"B"}'}},
                    ],
                },
            },
            {
                "id": "child1",
                "kind": "message",
                "loop_name": "agent:a",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{"id": "ask-a", "function": {"name": "AskUserQuestion", "arguments": '{"questions":[{"question":"A"}]}'}}],
                },
            },
            {
                "id": "child2",
                "kind": "message",
                "loop_name": "agent:b",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{"id": "ask-b", "function": {"name": "AskUserQuestion", "arguments": '{"questions":[{"question":"B"}]}'}}],
                },
            },
            {
                "id": "cp1",
                "kind": "child_pause",
                "loop_name": "root",
                "data": {
                    "child_loop_name": "agent:a",
                    "child_pause_tool_call_id": "ask-a",
                    "parent_fork_tool_call_id": "fork-1",
                    "source_loop": {"name": "agent:a", "description": "A"},
                    "pause_tool_data": {
                        "name": "builtin:AskUserQuestion",
                        "tool_call_id": "ask-a",
                        "arguments": {"questions": [{"question": "A"}]},
                        "source_loop": {"name": "agent:a", "description": "A"},
                    },
                },
            },
            {
                "id": "cp2",
                "kind": "child_pause",
                "loop_name": "root",
                "data": {
                    "child_loop_name": "agent:b",
                    "child_pause_tool_call_id": "ask-b",
                    "parent_fork_tool_call_id": "fork-2",
                    "source_loop": {"name": "agent:b", "description": "B"},
                    "pause_tool_data": {
                        "name": "builtin:AskUserQuestion",
                        "tool_call_id": "ask-b",
                        "arguments": {"questions": [{"question": "B"}]},
                        "source_loop": {"name": "agent:b", "description": "B"},
                    },
                },
            },
            {
                "id": "answer1",
                "kind": "ask_user_answer",
                "loop_name": "agent:a",
                "data": {"tool_call_id": "ask-a", "answer": "A-001"},
            },
        ]
    )

    turns = ProjectionBuilder().from_history(history)

    assert turns[0].tool_calls[0].status == "done"
    assert turns[0].tool_calls[1].status == "awaiting_answer"
    assert turns[1].tool_calls[0].status == "done"
    assert turns[2].tool_calls[0].status == "awaiting_answer"
