from __future__ import annotations

import json

from blade_agent.host.projections import PatchEnvelope, ProjectionBuilder, TurnProjection

from tests.projection_fixtures import FakeHistoryStore, event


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


def test_from_history_root_ask_user_pause() -> None:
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
                        {
                            "id": "ask-root-1",
                            "function": {
                                "name": "AskUserQuestion",
                                "arguments": '{"questions":[{"question":"订单编号是什么？"}]}',
                            },
                        }
                    ],
                },
            }
        ]
    )

    builder = ProjectionBuilder()
    turns = builder.from_history(history)

    assert turns[0].tool_calls[0].status == "awaiting_answer"
    assert turns[0].tool_calls[0].result == '{"questions": [{"question": "订单编号是什么？"}]}'

    builder.bootstrap(history)
    assert builder._latest_turns["root"].tool_calls[0].status == "awaiting_answer"


def test_from_history_does_not_restore_failed_root_ask_user() -> None:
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
                        {
                            "id": "ask-root-1",
                            "function": {
                                "name": "AskUserQuestion",
                                "arguments": '{"questions":"not an array"}',
                            },
                        }
                    ],
                },
            },
            {
                "id": "tool1",
                "kind": "message",
                "loop_name": "root",
                "message": {
                    "role": "tool",
                    "tool_call_id": "ask-root-1",
                    "content": '{"error":"questions 必须是数组"}',
                },
            },
        ]
    )

    turns = ProjectionBuilder().from_history(history)

    assert turns[0].tool_calls[0].status == "error"
    assert turns[0].tool_calls[0].result == '{"error":"questions 必须是数组"}'


def test_from_history_restores_repaired_root_ask_user_from_tool_result() -> None:
    normalized_result = (
        '{"questions":[{"question":"当前没有\\"新闻情报查询\\"技能，如何继续？",'
        '"options":[{"label":"继续","description":"改用其他方式"},'
        '{"label":"取消","description":"暂不继续"}]}]}'
    )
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
                        {
                            "id": "ask-root-1",
                            "function": {
                                "name": "AskUserQuestion",
                                "arguments": (
                                    '{"description":"确认后续方式","questions":'
                                    '"[{\\"question\\":\\"当前没有\\"新闻情报查询\\"技能，如何继续？\\"}]"}'
                                ),
                            },
                        }
                    ],
                },
            },
            {
                "id": "tool1",
                "kind": "message",
                "loop_name": "root",
                "message": {
                    "role": "tool",
                    "tool_call_id": "ask-root-1",
                    "content": normalized_result,
                },
            },
        ]
    )

    turns = ProjectionBuilder().from_history(history)

    assert turns[0].tool_calls[0].status == "awaiting_answer"
    assert json.loads(turns[0].tool_calls[0].result) == json.loads(normalized_result)


def test_bootstrap_pending_child_pauses_from_history() -> None:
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
                    "pause_tool_data": _pause_payload(),
                },
            },
        ]
    )

    builder = ProjectionBuilder()
    builder.bootstrap(history)

    assert builder._pending_child_pauses["ask-1"]["child_loop_name"] == "agent:child"
    assert builder._latest_turns["agent:child"].tool_calls[0].status == "awaiting_answer"
    assert builder._latest_turns["agent:child"].turn_id == "child1"


def test_bootstrap_consumes_ask_user_answer() -> None:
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
                    "pause_tool_data": _pause_payload(),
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

    builder = ProjectionBuilder()
    builder.bootstrap(history)

    assert builder._pending_child_pauses == {}


def test_bootstrap_root_ask_user_answer_clears_awaiting_answer() -> None:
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
                        {
                            "id": "ask-root-1",
                            "function": {
                                "name": "AskUserQuestion",
                                "arguments": '{"questions":[{"question":"订单编号是什么？"}]}',
                            },
                        }
                    ],
                },
            },
            {
                "id": "answer1",
                "kind": "ask_user_answer",
                "loop_name": "root",
                "data": {"tool_call_id": "ask-root-1", "answer": "A-001"},
            },
        ]
    )

    builder = ProjectionBuilder()
    turns = builder.from_history(history)

    assert turns[0].tool_calls[0].status == "done"
    assert turns[0].tool_calls[0].result is None

    builder.bootstrap(history)
    assert builder._latest_turns["root"].blocks[0].type == "ask_user_answer"


def test_bootstrap_allows_new_builder_to_clear_child_pause_on_answer() -> None:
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
                    "pause_tool_data": _pause_payload(),
                },
            },
        ]
    )

    second_builder = ProjectionBuilder()
    second_builder.bootstrap(history)
    projection = second_builder.on_event(
        event("loop:ask_user_answer", seconds=1, payload={"loop_name": "agent:child", "tool_call_id": "ask-1"})
    )

    assert isinstance(projection, list)
    assert len(projection) == 2
    child_projection, parent_projection = projection
    assert isinstance(child_projection, TurnProjection)
    assert isinstance(parent_projection, TurnProjection)
    assert child_projection.tool_calls[0].status == "done"
    assert parent_projection.tool_calls[0].status == "done"
    assert parent_projection.tool_calls[0].pending_question_ref is None
    assert second_builder._pending_child_pauses == {}


def test_bootstrap_preserves_live_turn_id_for_child_answer_clear() -> None:
    first_builder = ProjectionBuilder()
    streamed = [
        first_builder.on_event(event("loop:turn", seconds=0, payload={"loop_name": "agent:child", "turn": 1, "turn_id": "child1"})),
        first_builder.on_event(
            event(
                "llm:response:done",
                seconds=1,
                payload={
                    "loop_name": "agent:child",
                    "tool_calls": [{"id": "ask-1", "function": {"name": "AskUserQuestion", "arguments": '{"questions":[{"question":"订单编号是什么？"}]}'}}],
                },
            )
        ),
        first_builder.on_event(
            event("tool:result:done", seconds=2, payload={"loop_name": "agent:child", "tool_call_id": "ask-1", "content": '{"questions":[{"question":"订单编号是什么？"}]}'})
        ),
        first_builder.on_event(
            event(
                "loop:child_pause",
                seconds=3,
                payload={
                    "loop_name": "agent:child",
                    "child_loop_name": "agent:child",
                    "child_pause_tool_call_id": "ask-1",
                    "parent_loop_name": "root",
                    "parent_fork_tool_call_id": "fork-1",
                    "description": "检查订单",
                    "pause_tool_data": _pause_payload(),
                },
            )
        ),
    ]
    paused_projection = streamed[-1]
    assert isinstance(paused_projection, PatchEnvelope)
    assert paused_projection.data["turn"]["turn_id"] == "child1"

    history = FakeHistoryStore(
        [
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
                    "pause_tool_data": _pause_payload(),
                },
            },
        ]
    )

    second_builder = ProjectionBuilder()
    second_builder.bootstrap(history)
    assert second_builder._latest_turns["agent:child"].turn_id == "child1"

    projection = second_builder.on_event(
        event("loop:ask_user_answer", seconds=4, payload={"loop_name": "agent:child", "tool_call_id": "ask-1"})
    )

    assert isinstance(projection, TurnProjection)
    child_projection = projection
    assert isinstance(child_projection, TurnProjection)
    assert child_projection.turn_id == "child1"
    assert child_projection.tool_calls[0].status == "done"
