from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from blade_agent.core.events import Event
from blade_agent.host.projections import PatchEnvelope, ProjectionBuilder, TurnKind, TurnProjection


@dataclass
class _FakeHistoryStore:
    _entries: list[dict[str, Any]]
    branch_tip_seen: str | None = None

    def append(self, entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
        del branch_tip
        self._entries.append(entry)
        return str(entry.get("id", ""))

    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        self.branch_tip_seen = branch_tip
        return list(self._entries)

    def list_checkpoints(self, *, granularity=None, branch_tip: str | None = None) -> list[dict[str, Any]]:
        raise NotImplementedError

    def checkout(self, checkpoint_id: str, position: str) -> dict[str, Any]:
        raise NotImplementedError

    def get_pending_tool_calls(self, *, branch_tip: str | None = None) -> list[tuple[str, dict[str, Any]]]:
        return []

    @property
    def branches(self) -> list[str]:
        return []

    @property
    def active_branch(self) -> str | None:
        return None


def _event(
    event_type: str,
    *,
    seconds: int,
    payload: dict[str, Any] | None = None,
) -> Event:
    return Event(
        type=event_type,
        session_id="session-1",
        payload=payload or {},
        timestamp=datetime(2026, 4, 4, 12, 0, tzinfo=timezone.utc) + timedelta(seconds=seconds),
    )


def _strip_turn(turn: TurnProjection) -> dict[str, Any]:
    return {
        "status": turn.status,
        "blocks": [
            {
                "type": block.type,
                "content": block.content,
                "tool_call_id": block.tool_call_id,
                "tool_name": block.tool_name,
                "display_name": block.display_name,
            }
            for block in turn.blocks
        ],
        "tool_calls": [
            {
                "id": tool_call.id,
                "tool_name": tool_call.tool_name,
                "display_name": tool_call.display_name,
                "arguments": tool_call.arguments,
                "status": tool_call.status,
                "result": tool_call.result,
            }
            for tool_call in turn.tool_calls
        ],
        "model": turn.model,
        "usage": turn.usage,
    }


def test_projection_builder_on_event_accumulates_blocks_and_sequences() -> None:
    builder = ProjectionBuilder(lambda name: {"Bash": "执行命令"}.get(name, name))

    outputs = [
        builder.on_event(_event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1, "model": "gpt-5"})),
        builder.on_event(_event("llm:thinking:delta", seconds=1, payload={"loop_name": "root", "content": "先分析"})),
        builder.on_event(_event("llm:content:delta", seconds=2, payload={"loop_name": "root", "content": "读取"})),
        builder.on_event(_event("llm:content:delta", seconds=3, payload={"loop_name": "root", "content": "文件"})),
        builder.on_event(
            _event(
                "llm:tool_call:created",
                seconds=4,
                payload={
                    "loop_name": "root",
                    "id": "call_1",
                    "function": {
                        "name": "Bash",
                        "arguments": '{"command":"ls","description":"列出目录"}',
                    },
                },
            )
        ),
        builder.on_event(
            _event(
                "llm:response:done",
                seconds=5,
                payload={
                    "loop_name": "root",
                    "model": "gpt-5",
                    "usage": {"total_tokens": 12},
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
            _event(
                "tool:result:done",
                seconds=6,
                payload={"loop_name": "root", "tool_call_id": "call_1", "content": "ok"},
            )
        ),
        builder.on_event(
            _event(
                "mode:change",
                seconds=7,
                payload={
                    "loop_name": "root",
                    "from_mode": "executing",
                    "to_mode": "planning",
                },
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
    assert end.duration_ms == 6000
    assert end.model == "gpt-5"
    assert end.usage == {"total_tokens": 12}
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


def test_projection_builder_waits_for_pause_tool_until_chat_end() -> None:
    builder = ProjectionBuilder()

    outputs = [
        builder.on_event(_event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1})),
        builder.on_event(
            _event(
                "llm:response:done",
                seconds=1,
                payload={
                    "loop_name": "root",
                    "tool_calls": [
                        {
                            "id": "call_pause",
                            "function": {"name": "ExitPlanMode", "arguments": "{}"},
                        }
                    ],
                },
            )
        ),
        builder.on_event(
            _event(
                "tool:result:done",
                seconds=2,
                payload={
                    "loop_name": "root",
                    "tool_call_id": "call_pause",
                    "content": '{"status":"awaiting_confirmation"}',
                },
            )
        ),
        builder.on_event(_event("chat:end", seconds=3, payload={"loop_name": "root", "status": "paused"})),
    ]

    realized = [item for item in outputs if item is not None]
    assert isinstance(realized[2], PatchEnvelope)
    assert isinstance(realized[3], TurnProjection)
    assert realized[3].status == "paused"
    assert realized[3].tool_calls[0].status == "done"


def test_projection_builder_marks_last_turn_interrupted_on_chat_end() -> None:
    builder = ProjectionBuilder()

    start = builder.on_event(_event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    final = builder.on_event(
        _event("chat:end", seconds=1, payload={"loop_name": "root", "status": "interrupted"})
    )

    assert isinstance(start, TurnProjection)
    assert isinstance(final, TurnProjection)
    assert final.turn_id == start.turn_id
    assert final.status == "interrupted"


def test_projection_builder_generates_unique_stream_turn_ids_across_chat_runs() -> None:
    builder = ProjectionBuilder()

    first_start = builder.on_event(
        _event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1})
    )
    first_end = builder.on_event(
        _event(
            "llm:response:done",
            seconds=1,
            payload={"loop_name": "root", "content": "first"},
        )
    )
    second_start = builder.on_event(
        _event("loop:turn", seconds=2, payload={"loop_name": "root", "turn": 1})
    )

    assert isinstance(first_start, TurnProjection)
    assert isinstance(first_end, TurnProjection)
    assert isinstance(second_start, TurnProjection)
    assert first_start.turn_id == first_end.turn_id
    assert second_start.turn_id != first_start.turn_id


def test_projection_builder_generates_unique_turn_ids_across_builder_instances() -> None:
    first_builder = ProjectionBuilder()
    second_builder = ProjectionBuilder()

    first_start = first_builder.on_event(
        _event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1})
    )
    second_start = second_builder.on_event(
        _event("loop:turn", seconds=1, payload={"loop_name": "root", "turn": 1})
    )

    assert isinstance(first_start, TurnProjection)
    assert isinstance(second_start, TurnProjection)
    assert first_start.turn_id != second_start.turn_id


def test_projection_builder_plan_status_keeps_status_payload() -> None:
    builder = ProjectionBuilder()

    projection = builder.on_event(
        _event(
            "plan:status:update",
            seconds=0,
            payload={
                "loop_name": "root",
                "plan_yaml": "title: test",
                "statuses": {"1": "done"},
            },
        )
    )

    assert isinstance(projection, TurnProjection)
    assert projection.blocks[0].type == "plan_status"
    assert projection.blocks[0].content == {
        "plan_yaml": "title: test",
        "statuses": {"1": "done"},
    }


def test_projection_builder_from_history_keeps_planning_summary_and_builds_compaction_turn() -> None:
    builder = ProjectionBuilder()
    store = _FakeHistoryStore(
        [
            {
                "id": "planning-summary-1",
                "kind": "planning_summary",
                "loop_name": "root",
                "message": {
                    "role": "user",
                    "content": "<planning-summary>summary</planning-summary>",
                },
            },
            {
                "id": "compaction-1",
                "kind": "compaction",
                "loop_name": "root",
                "message": {
                    "role": "user",
                    "content": "<compaction-summary>\ncompressed context\n</compaction-summary>",
                },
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
        _event(
            "bg:started",
            seconds=0,
            payload={
                "loop_name": "root",
                "task_id": "task-1",
                "command": "sleep 1",
                "description": "run task",
            },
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
        "metadata": {
            "task_id": "task-1",
            "command": "sleep 1",
            "description": "run task",
        },
    }


def test_projection_builder_workspace_changed_uses_patch_envelope() -> None:
    builder = ProjectionBuilder()

    builder.on_event(_event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    patch = builder.on_event(
        _event(
            "workspace:changed",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_call_id": "call_1",
                "function": {"name": "Write"},
            },
        )
    )

    assert isinstance(patch, PatchEnvelope)
    assert patch.patch_type == "workspace_changed"
    assert patch.data["workspace_changed"] == {
        "tool_call_id": "call_1",
        "tool_name": "Write",
    }
    assert patch.data["turn"]["turn_id"] == patch.turn_id


def test_projection_builder_on_event_attaches_tool_ui_block() -> None:
    builder = ProjectionBuilder()

    builder.on_event(_event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    builder.on_event(
        _event(
            "llm:response:done",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "function": {"name": "UiPreviewHtml", "arguments": "{}"},
                    }
                ],
            },
        )
    )
    patch = builder.on_event(
        _event(
            "loop:tool_ui",
            seconds=2,
            payload={
                "loop_name": "root",
                "tool_call_id": "call_1",
                "ui": {
                    "resourceHTML": "<html><body>demo</body></html>",
                    "target": "preview",
                    "height": 240,
                    "title": "演示",
                },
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

    builder.on_event(_event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1}))
    builder.on_event(
        _event(
            "llm:response:done",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "function": {"name": "UiPreviewHtml", "arguments": "{}"},
                    }
                ],
            },
        )
    )
    builder.on_event(
        _event(
            "loop:tool_ui",
            seconds=2,
            payload={
                "loop_name": "root",
                "tool_call_id": "call_1",
                "ui": {
                    "resourceHTML": "<html><body>demo</body></html>",
                    "target": "preview",
                    "height": 240,
                    "title": "演示",
                },
            },
        )
    )
    final_turn = builder.on_event(
        _event(
            "tool:result:done",
            seconds=3,
            payload={"loop_name": "root", "tool_call_id": "call_1", "content": "ok"},
        )
    )

    assert isinstance(final_turn, TurnProjection)
    assert any(block.type == "tool_ui" for block in final_turn.blocks)


def test_projection_builder_from_history_reconstructs_final_turns() -> None:
    history = _FakeHistoryStore(
        [
            {
                "id": "u1",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "user", "content": "你好"},
            },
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
                        {
                            "type": "tool_call",
                            "id": "call_1",
                            "name": "Bash",
                            "arguments": '{"command":"ls","description":"列出目录"}',
                        },
                    ],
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
            },
            {
                "id": "t1",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "tool", "tool_call_id": "call_1", "content": "ok"},
            },
            {
                "id": "p1",
                "kind": "mode_change",
                "loop_name": "root",
                "data": {"from": "executing", "to": "planning"},
            },
            {
                "id": "p2",
                "kind": "mode_change",
                "loop_name": "root",
                "data": {"from": "planning", "to": "executing"},
            },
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


def test_projection_builder_from_history_attaches_tool_ui_to_assistant_turn() -> None:
    history = _FakeHistoryStore(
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
                            "id": "call_1",
                            "function": {"name": "UiInlineHtml", "arguments": "{}"},
                        }
                    ],
                },
            },
            {
                "id": "t1",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "tool", "tool_call_id": "call_1", "content": '{"message":"ok"}'},
            },
            {
                "id": "ui1",
                "kind": "tool_ui",
                "loop_name": "root",
                "parent_id": "a1",
                "data": {
                    "tool_call_id": "call_1",
                    "ui": {
                        "resourceHTML": "<html><body>demo</body></html>",
                        "target": "inline",
                        "height": 220,
                        "title": "inline demo",
                    },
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
def test_projection_builder_from_history_reconstructs_plan_status_entries() -> None:
    history = _FakeHistoryStore(
        [
            {
                "id": "ps1",
                "kind": "plan_status",
                "loop_name": "root",
                "data": {
                    "plan_yaml": "title: demo",
                    "statuses": {"1": "done"},
                },
            }
        ]
    )

    turns = ProjectionBuilder().from_history(history)

    assert len(turns) == 1
    assert turns[0].blocks[0].type == "plan_status"
    assert turns[0].blocks[0].content == {
        "plan_yaml": "title: demo",
        "statuses": {"1": "done"},
    }


def test_projection_builder_from_history_reconstructs_ask_user_answer_entries() -> None:
    history = _FakeHistoryStore(
        [
            {
                "id": "ask1",
                "kind": "ask_user_answer",
                "loop_name": "root",
                "data": {
                    "tool_call_id": "tc-ask",
                    "selections": {"0": [1]},
                    "custom": {"1": "其他"},
                },
            }
        ]
    )

    turns = ProjectionBuilder().from_history(history)

    assert len(turns) == 1
    block = turns[0].blocks[0]
    assert block.type == "ask_user_answer"
    assert block.tool_call_id == "tc-ask"
    assert block.content == {
        "tool_call_id": "tc-ask",
        "selections": {"0": [1]},
        "custom": {"1": "其他"},
    }


def test_projection_builder_streaming_and_history_final_state_match() -> None:
    builder = ProjectionBuilder()
    streamed = [
        builder.on_event(_event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1})),
        builder.on_event(_event("llm:thinking:delta", seconds=1, payload={"loop_name": "root", "content": "思考"})),
        builder.on_event(_event("llm:content:delta", seconds=2, payload={"loop_name": "root", "content": "结果"})),
        builder.on_event(
            _event(
                "llm:response:done",
                seconds=3,
                payload={
                    "loop_name": "root",
                    "tool_calls": [
                        {
                            "id": "call_1",
                            "function": {
                                "name": "Bash",
                                "arguments": '{"command":"pwd","description":"输出当前目录"}',
                            },
                        }
                    ],
                },
            )
        ),
        builder.on_event(
            _event(
                "tool:result:done",
                seconds=4,
                payload={"loop_name": "root", "tool_call_id": "call_1", "content": "ok"},
            )
        ),
    ]
    final_streamed = streamed[-1]
    assert isinstance(final_streamed, TurnProjection)

    history = _FakeHistoryStore(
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
                        {
                            "type": "tool_call",
                            "id": "call_1",
                            "name": "Bash",
                            "arguments": '{"command":"pwd","description":"输出当前目录"}',
                        },
                    ],
                    "tool_calls": [
                        {
                            "id": "call_1",
                            "function": {
                                "name": "Bash",
                                "arguments": '{"command":"pwd","description":"输出当前目录"}',
                            },
                        }
                    ],
                },
            },
            {
                "id": "t1",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "tool", "tool_call_id": "call_1", "content": "ok"},
            },
        ]
    )

    historical = ProjectionBuilder().from_history(history)[0]

    assert _strip_turn(final_streamed) == _strip_turn(historical)


def test_projection_builder_from_history_keeps_assistant_messages_as_distinct_turns() -> None:
    history = _FakeHistoryStore(
        [
            {
                "id": "a1",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "assistant", "content": "first"},
            },
            {
                "id": "a2",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "assistant", "content": "second"},
            },
        ]
    )

    turns = ProjectionBuilder().from_history(history)

    assert [turn.turn_id for turn in turns] == ["a1", "a2"]
    assert [turn.blocks[0].content for turn in turns] == ["first", "second"]


def test_projection_builder_stream_drops_stale_memory_refs_after_failed_run() -> None:
    builder = ProjectionBuilder()

    assert builder.on_event(
        _event(
            "memory:inject:done",
            seconds=0,
            payload={
                "loop_name": "root",
                "turn_id": "stale-turn",
                "memory_refs": [{"id": 1, "content_preview": "旧经验", "skill_name": None}],
            },
        )
    ) is None
    assert builder.on_event(
        _event("chat:end", seconds=1, payload={"loop_name": "root", "status": "failed"})
    ) is None

    start = builder.on_event(
        _event("loop:turn", seconds=2, payload={"loop_name": "root", "turn_id": "fresh-turn"})
    )
    assert isinstance(start, TurnProjection)
    assert start.turn_id == "fresh-turn"
    assert start.memory_refs is None


def test_projection_builder_from_history_drops_stale_memory_refs_after_failed_run() -> None:
    history = _FakeHistoryStore(
        [
            {
                "id": "u1",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "user", "content": "第一次尝试"},
            },
            {
                "id": "m1",
                "kind": "memory_inject",
                "loop_name": "root",
                "data": {
                    "turn_id": "failed-turn",
                    "memory_refs": [{"id": 1, "content_preview": "旧经验", "skill_name": None}],
                },
            },
            {
                "id": "u2",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "user", "content": "重新来"},
            },
            {
                "id": "a2",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "assistant", "content": "新的回复"},
            },
        ]
    )

    turns = ProjectionBuilder().from_history(history)
    assistant_turns = [turn for turn in turns if turn.role == "assistant"]
    assert len(assistant_turns) == 1
    assert assistant_turns[0].turn_id == "a2"
    assert assistant_turns[0].memory_refs is None
