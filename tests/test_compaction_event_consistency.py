from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from blade_agent.core.events import Event
from blade_agent.host.projections import ProjectionBuilder, TurnProjection


class _FakeHistoryStore:
    def __init__(self, entries: list[dict[str, Any]]) -> None:
        self._entries = entries

    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        del branch_tip
        return list(self._entries)


def _event(event_type: str, *, seconds: int, payload: dict[str, Any]) -> Event:
    return Event(
        type=event_type,
        session_id="session-1",
        payload=payload,
        timestamp=datetime(2026, 4, 18, 12, 0, tzinfo=timezone.utc) + timedelta(seconds=seconds),
    )


def _normalize(turns: list[TurnProjection]) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    for index, turn in enumerate(turns, start=1):
        normalized.append(
            {
                "sequence": index,
                "id": turn.id,
                "turn_id": turn.turn_id,
                "loop_id": turn.loop_id,
                "kind": str(turn.kind),
                "role": turn.role,
                "status": turn.status,
                "blocks": [
                    {
                        "type": block.type,
                        "content": block.content,
                        "tool_call_id": block.tool_call_id,
                        "tool_name": block.tool_name,
                    }
                    for block in turn.blocks
                ],
                "tool_calls": [
                    {
                        "id": tool_call.id,
                        "tool_name": tool_call.tool_name,
                        "arguments": tool_call.arguments,
                        "status": tool_call.status,
                        "result": tool_call.result,
                    }
                    for tool_call in turn.tool_calls
                ],
                "model": turn.model,
                "usage": turn.usage,
                "compaction_id": turn.compaction_id,
                "archived_count": turn.archived_count,
                "tokens_before": turn.tokens_before,
                "tokens_after": turn.tokens_after,
                "saved_ratio": turn.saved_ratio,
                "trigger": turn.trigger,
            }
        )
    return normalized


def _user_turn(entry_id: str, content: str) -> list[TurnProjection]:
    return ProjectionBuilder().from_history(
        _FakeHistoryStore(
            [
                {
                    "id": entry_id,
                    "kind": "message",
                    "loop_name": "root",
                    "message": {"role": "user", "content": content},
                }
            ]
        )
    )


def _assistant_turn(entry_id: str, content: str, *, seconds: int) -> TurnProjection:
    builder = ProjectionBuilder()
    builder.on_event(
        _event("loop:turn", seconds=seconds, payload={"loop_name": "root", "turn_id": entry_id})
    )
    builder.on_event(
        _event("llm:content:delta", seconds=seconds + 1, payload={"loop_name": "root", "content": content})
    )
    final = builder.on_event(
        _event("llm:response:done", seconds=seconds + 2, payload={"loop_name": "root"})
    )
    assert isinstance(final, TurnProjection)
    return final


def _compaction_turn(
    compaction_id: str,
    *,
    tokens_before: int,
    tokens_after: int,
    archived_count: int,
    trigger: str,
    seconds: int,
) -> TurnProjection:
    builder = ProjectionBuilder()
    builder.on_event(
        _event(
            "compaction:start",
            seconds=seconds,
            payload={
                "loop_name": "root",
                "compaction_id": compaction_id,
                "tokens_before": tokens_before,
                "trigger": trigger,
            },
        )
    )
    final = builder.on_event(
        _event(
            "compaction:end",
            seconds=seconds + 1,
            payload={
                "loop_name": "root",
                "compaction_id": compaction_id,
                "tokens_before": tokens_before,
                "tokens_after": tokens_after,
                "saved_ratio": 1 - (tokens_after / tokens_before),
                "archived_count": archived_count,
                "trigger": trigger,
            },
        )
    )
    assert isinstance(final, TurnProjection)
    return final


def _compaction_entry(
    compaction_id: str,
    *,
    tokens_before: int,
    tokens_after: int,
    archived_count: int,
    trigger: str,
) -> dict[str, Any]:
    return {
        "id": f"entry-{compaction_id}",
        "kind": "compaction",
        "loop_name": "root",
        "message": {"role": "user", "content": f"<compaction-summary>\n{compaction_id}\n</compaction-summary>"},
        "data": {
            "compaction_id": compaction_id,
            "archived_files": [
                {"relative_path": f"archive/{compaction_id}/{index}.json"}
                for index in range(archived_count)
            ],
            "tokens_before": tokens_before,
            "tokens_after": tokens_after,
            "saved_ratio": 1 - (tokens_after / tokens_before),
            "trigger": trigger,
        },
    }


def test_compaction_stream_and_history_match_for_single_compaction() -> None:
    streamed = [_compaction_turn("cmp-1", tokens_before=100, tokens_after=40, archived_count=2, trigger="auto", seconds=0)]
    history = ProjectionBuilder().from_history(
        _FakeHistoryStore(
            [_compaction_entry("cmp-1", tokens_before=100, tokens_after=40, archived_count=2, trigger="auto")]
        )
    )

    assert _normalize(streamed) == _normalize(history)


def test_manual_abort_before_start_matches_history() -> None:
    live = ProjectionBuilder().on_event(
        _event(
            "compaction:abort",
            seconds=0,
            payload={
                "loop_name": "root",
                "compaction_id": "cmp-cancelled",
                "reason": "user_cancel",
                "trigger": "manual",
            },
        )
    )
    assert isinstance(live, TurnProjection)
    history = ProjectionBuilder().from_history(
        _FakeHistoryStore(
            [{
                "id": "abort-entry",
                "kind": "compaction",
                "loop_name": "root",
                "data": {
                    "compaction_id": "cmp-cancelled",
                    "trigger": "manual",
                    "status": "interrupted",
                    "failure_reason": "user_cancel",
                },
            }]
        )
    )
    assert _normalize([live]) == _normalize(history)


def test_compaction_stream_and_history_match_for_multiple_compactions() -> None:
    streamed = [
        _compaction_turn("cmp-1", tokens_before=100, tokens_after=40, archived_count=1, trigger="auto", seconds=0),
        _compaction_turn("cmp-2", tokens_before=120, tokens_after=30, archived_count=0, trigger="manual", seconds=10),
    ]
    history = ProjectionBuilder().from_history(
        _FakeHistoryStore(
            [
                _compaction_entry("cmp-1", tokens_before=100, tokens_after=40, archived_count=1, trigger="auto"),
                _compaction_entry("cmp-2", tokens_before=120, tokens_after=30, archived_count=0, trigger="manual"),
            ]
        )
    )

    assert _normalize(streamed) == _normalize(history)


def test_compaction_stream_and_history_match_when_mixed_with_chat_turns() -> None:
    streamed = [
        *_user_turn("u1", "first user"),
        _assistant_turn("a1", "first assistant", seconds=0),
        _compaction_turn("cmp-1", tokens_before=150, tokens_after=60, archived_count=1, trigger="forced_retry", seconds=10),
        *_user_turn("u2", "second user"),
        _assistant_turn("a2", "second assistant", seconds=20),
    ]
    history = ProjectionBuilder().from_history(
        _FakeHistoryStore(
            [
                {
                    "id": "u1",
                    "kind": "message",
                    "loop_name": "root",
                    "message": {"role": "user", "content": "first user"},
                },
                {
                    "id": "a1",
                    "kind": "message",
                    "loop_name": "root",
                    "message": {
                        "role": "assistant",
                        "content": "first assistant",
                        "_blocks": [{"type": "text", "text": "first assistant"}],
                    },
                },
                _compaction_entry(
                    "cmp-1",
                    tokens_before=150,
                    tokens_after=60,
                    archived_count=1,
                    trigger="forced_retry",
                ),
                {
                    "id": "u2",
                    "kind": "message",
                    "loop_name": "root",
                    "message": {"role": "user", "content": "second user"},
                },
                {
                    "id": "a2",
                    "kind": "message",
                    "loop_name": "root",
                    "message": {
                        "role": "assistant",
                        "content": "second assistant",
                        "_blocks": [{"type": "text", "text": "second assistant"}],
                    },
                },
            ]
        )
    )

    assert _normalize(streamed) == _normalize(history)


def _fallback_compaction_entry(compaction_id: str) -> dict[str, Any]:
    return {
        "id": f"entry-{compaction_id}",
        "kind": "compaction",
        "loop_name": "root",
        "message": {
            "role": "user",
            "content": f"<compaction-summary>\n{compaction_id}\n</compaction-summary>",
        },
        "data": {
            "compaction_id": compaction_id,
            "archived_files": [],
            "tokens_before": 100,
            "tokens_after": 40,
            "saved_ratio": 0.6,
            "trigger": "auto",
            "fallback_applied": True,
            "fallback_reason": "摘要连续 3 次生成失败",
        },
    }


def test_fallback_compaction_stays_failed_after_end_event() -> None:
    """降级截断时 compaction:end 紧跟 compaction:error，不得把 failed 覆盖成 completed。"""
    builder = ProjectionBuilder()
    builder.on_event(
        _event(
            "compaction:start",
            seconds=0,
            payload={"loop_name": "root", "compaction_id": "cmp-fb", "tokens_before": 100, "trigger": "auto"},
        )
    )
    builder.on_event(
        _event(
            "compaction:error",
            seconds=1,
            payload={
                "loop_name": "root",
                "compaction_id": "cmp-fb",
                "reason": "摘要连续 3 次生成失败",
                "fallback_applied": True,
            },
        )
    )
    final = builder.on_event(
        _event(
            "compaction:end",
            seconds=2,
            payload={
                "loop_name": "root",
                "compaction_id": "cmp-fb",
                "tokens_before": 100,
                "tokens_after": 40,
                "saved_ratio": 0.6,
                "archived_count": 0,
                "trigger": "auto",
            },
        )
    )

    assert isinstance(final, TurnProjection)
    assert final.status == "failed", "compaction:end 不得把降级失败覆盖成成功"
    assert final.failure_reason == "摘要连续 3 次生成失败"
    assert final.fallback_applied is True
    # end 携带的统计信息仍要合并进来，卡片才有 token 数可显示
    assert final.tokens_after == 40


def test_fallback_compaction_stream_and_history_match() -> None:
    """流式与历史必须产生相同渲染结果（CLAUDE.md 的强约定）。"""
    builder = ProjectionBuilder()
    builder.on_event(
        _event(
            "compaction:start",
            seconds=0,
            payload={"loop_name": "root", "compaction_id": "cmp-fb", "tokens_before": 100, "trigger": "auto"},
        )
    )
    builder.on_event(
        _event(
            "compaction:error",
            seconds=1,
            payload={
                "loop_name": "root",
                "compaction_id": "cmp-fb",
                "reason": "摘要连续 3 次生成失败",
                "fallback_applied": True,
            },
        )
    )
    streamed = builder.on_event(
        _event(
            "compaction:end",
            seconds=2,
            payload={
                "loop_name": "root",
                "compaction_id": "cmp-fb",
                "tokens_before": 100,
                "tokens_after": 40,
                "saved_ratio": 0.6,
                "archived_count": 0,
                "trigger": "auto",
            },
        )
    )
    assert isinstance(streamed, TurnProjection)

    history = ProjectionBuilder().from_history(
        _FakeHistoryStore([_fallback_compaction_entry("cmp-fb")])
    )

    assert _normalize([streamed]) == _normalize(history)
    assert history[-1].failure_reason == streamed.failure_reason
    assert history[-1].fallback_applied is True


def test_projection_does_not_leak_unknown_entry_data_fields() -> None:
    """投影只暴露白名单字段。

    /api/share/{token} 会把原始 entry 直接返回给分享链接查看者，所以 data 里
    不该出现敏感内容；这里守住第二道防线——即使有人往 data 加了内部字段，
    投影也不会跟着把它渲染出去。
    """
    entry = _fallback_compaction_entry("cmp-fb")
    entry["data"]["internal_debug_note"] = "Error code: 401 - invalid api key"

    history = ProjectionBuilder().from_history(_FakeHistoryStore([entry]))

    rendered = history[-1].model_dump_json()
    assert "401" not in rendered
    assert "invalid api key" not in rendered


def test_next_compaction_after_failure_can_still_succeed() -> None:
    """下一轮压缩是新的 compaction_id，不受上一轮失败影响。"""
    builder = ProjectionBuilder()
    builder.on_event(
        _event(
            "compaction:error",
            seconds=0,
            payload={
                "loop_name": "root",
                "compaction_id": "cmp-failed",
                "reason": "摘要连续 3 次生成失败",
                "fallback_applied": True,
            },
        )
    )
    builder.on_event(
        _event(
            "compaction:start",
            seconds=1,
            payload={"loop_name": "root", "compaction_id": "cmp-next", "tokens_before": 100, "trigger": "auto"},
        )
    )
    final = builder.on_event(
        _event(
            "compaction:end",
            seconds=2,
            payload={
                "loop_name": "root",
                "compaction_id": "cmp-next",
                "tokens_before": 100,
                "tokens_after": 30,
                "archived_count": 1,
                "trigger": "auto",
            },
        )
    )

    assert isinstance(final, TurnProjection)
    assert final.status == "completed"
    assert final.failure_reason is None
