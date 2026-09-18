"""全会话统计折叠的定向回归（#2581 D1）。

纯函数用例：固定输入 → 固定输出，不碰磁盘与 DB。
"""

from __future__ import annotations

from typing import Any

from blade_agent.host.sessions.session_stats import (
    SessionStatsSnapshot,
    fold_session_stats,
)


def _assistant(
    entry_id: str,
    *,
    duration_ms: int | None = None,
    first_token_ms: int | None = None,
    stream_duration_ms: int | None = None,
    usage: dict[str, Any] | None = None,
    error: bool = False,
    interrupted: bool = False,
    loop_name: str = "root",
) -> dict[str, Any]:
    message: dict[str, Any] = {"role": "assistant", "content": "ok"}
    if duration_ms is not None:
        message["_duration_ms"] = duration_ms
    if first_token_ms is not None:
        message["_first_token_ms"] = first_token_ms
    if stream_duration_ms is not None:
        message["_stream_duration_ms"] = stream_duration_ms
    if usage is not None:
        message["_usage"] = usage
    if error:
        message["_error"] = True
    if interrupted:
        message["_interrupted"] = True
    return {"kind": "message", "id": entry_id, "loop_name": loop_name, "message": message}


def _tool(entry_id: str, duration_ms: int | None, *, loop_name: str = "root") -> dict[str, Any]:
    message: dict[str, Any] = {"role": "tool", "content": "done"}
    if duration_ms is not None:
        message["_duration_ms"] = duration_ms
    return {"kind": "message", "id": entry_id, "loop_name": loop_name, "message": message}


def _snapshot(**kwargs: Any) -> SessionStatsSnapshot:
    return SessionStatsSnapshot(branch_tip="tip", **kwargs)


def test_issue_worked_example_ttft_and_decode() -> None:
    """两条成功请求 TTFT=100/300ms、decode=100/300ms、completion=10/30。

    平均 TTFT=200ms、解码=100 tok/s；再加一条无 TTFT/usage 的请求后平均不变。
    """
    entries = [
        _assistant(
            "a1",
            duration_ms=500,
            first_token_ms=100,
            stream_duration_ms=100,
            usage={"prompt_tokens": 10, "completion_tokens": 10},
        ),
        _assistant(
            "a2",
            duration_ms=900,
            first_token_ms=300,
            stream_duration_ms=300,
            usage={"prompt_tokens": 10, "completion_tokens": 30},
        ),
        # 只有真实请求边界、没有 TTFT 也没有 usage：不进 TTFT/解码/token 分母。
        _assistant("a3-no-token", duration_ms=50),
    ]
    reported = fold_session_stats(_snapshot(entries=entries))

    assert reported["total"]["ttft_ms"]["value"] == 200.0
    assert reported["total"]["ttft_ms"]["sample_count"] == 2
    assert reported["total"]["decode_tokens_per_second"]["value"] == 100.0
    assert reported["total"]["decode_tokens_per_second"]["sample_count"] == 2
    assert reported["total"]["model_requests"]["sample_count"] == 3


def test_zero_ttft_is_a_valid_sample() -> None:
    entries = [_assistant("a1", duration_ms=100, first_token_ms=0, stream_duration_ms=50)]
    reported = fold_session_stats(_snapshot(entries=entries))
    assert reported["total"]["ttft_ms"]["value"] == 0.0
    assert reported["total"]["ttft_ms"]["sample_count"] == 1


def test_running_request_does_not_enter_success_averages() -> None:
    reported = fold_session_stats(_snapshot(entries=[
        _assistant("running", first_token_ms=100, stream_duration_ms=50,
                   usage={"completion_tokens": 10}),
    ]))
    assert reported["total"]["model_requests"]["running"] == 1
    assert reported["total"]["ttft_ms"]["sample_count"] == 0
    assert reported["total"]["decode_tokens_per_second"]["sample_count"] == 0


def test_total_usage_completeness_uses_combined_valid_samples() -> None:
    complete = _assistant("kept", usage={"prompt_tokens": 100, "completion_tokens": 20})
    incomplete = _assistant("gone", usage={"prompt_tokens": 50})
    for entries, children in [([complete], []), ([], [complete]), ([complete], [incomplete])]:
        reported = fold_session_stats(_snapshot(
            entries=entries, child_entries=children, deprecated_ids=frozenset({"gone"}),
        ))
        assert reported["total"]["total_tokens"]["complete"] is True
        assert reported["total"]["total_tokens"]["total"] == 120
    empty = fold_session_stats(_snapshot())
    assert empty["total"]["total_tokens"]["complete"] is False


def test_deprecated_entries_do_not_affect_usage_or_delivery() -> None:
    reported = fold_session_stats(_snapshot(
        entries=[
            _assistant("kept", usage={"prompt_tokens": 100, "completion_tokens": 20}),
            _assistant("gone", usage={"prompt_tokens": 50}),
        ],
        annotations=[
            {"kind": "turn_timing", "data": {"turn_id": entry_id, "first_token_delivery_ms": delay}}
            for entry_id, delay in [("kept", 20), ("gone", 900)]
        ],
        deprecated_ids=frozenset({"gone"}),
    ))
    assert reported["main"]["total_tokens"]["complete"] is True
    assert reported["main"]["first_token_delivery_ms"]["value"] == 20
    assert reported["main"]["first_token_delivery_ms"]["sample_count"] == 1


def test_cache_hit_ratio_uses_only_reporting_requests() -> None:
    """prompt=100/cached=80 与 prompt=900 未报告 cache → 80%，样本数 1。"""
    entries = [
        _assistant(
            "a1",
            duration_ms=100,
            first_token_ms=1,
            usage={"prompt_tokens": 100, "completion_tokens": 1, "cached_tokens": 80},
        ),
        _assistant(
            "a2",
            duration_ms=100,
            first_token_ms=1,
            usage={"prompt_tokens": 900, "completion_tokens": 1},
        ),
    ]
    reported = fold_session_stats(_snapshot(entries=entries))
    assert reported["total"]["cache_hit_ratio"]["value"] == 0.8
    assert reported["total"]["cache_hit_ratio"]["sample_count"] == 1


def test_missing_cache_denominator_returns_null() -> None:
    entries = [_assistant("a1", duration_ms=10, first_token_ms=1)]
    reported = fold_session_stats(_snapshot(entries=entries))
    assert reported["total"]["cache_hit_ratio"]["value"] is None
    assert reported["total"]["cache_hit_ratio"]["sample_count"] == 0


def test_failed_and_cancelled_requests_do_not_enter_success_averages() -> None:
    entries = [
        _assistant("ok", duration_ms=200, first_token_ms=100, stream_duration_ms=100,
                   usage={"prompt_tokens": 1, "completion_tokens": 5}),
        _assistant("failed", duration_ms=800, first_token_ms=50, stream_duration_ms=700,
                   error=True, usage={"prompt_tokens": 1, "completion_tokens": 50}),
        _assistant("cancelled", duration_ms=400, interrupted=True),
    ]
    reported = fold_session_stats(_snapshot(entries=entries))
    requests = reported["total"]["model_requests"]
    assert requests["success"] == 1
    assert requests["error"] == 1
    assert requests["cancelled"] == 1
    # 失败/取消耗时计入总耗时样本，但不进 TTFT/解码平均。
    assert reported["total"]["model_duration_ms"]["sample_count"] == 3
    assert reported["total"]["model_duration_ms"]["total"] == 1400
    assert reported["total"]["ttft_ms"]["sample_count"] == 1
    assert reported["total"]["ttft_ms"]["value"] == 100.0
    assert reported["total"]["decode_tokens_per_second"]["value"] == 50.0


def test_usage_only_legacy_message_is_not_a_request_sample() -> None:
    legacy = {"kind": "message", "id": "old", "message": {
        "role": "assistant", "content": "x", "_usage": {"prompt_tokens": 5, "completion_tokens": 5},
    }}
    reported = fold_session_stats(_snapshot(entries=[legacy]))
    # 旧消息只有 usage 时不能据此编造请求状态。
    assert reported["total"]["model_requests"]["sample_count"] == 0
    assert reported["total"]["prompt_tokens"]["total"] == 5


def test_prompt_only_usage_marks_total_incomplete() -> None:
    entries = [
        _assistant("a1", duration_ms=10, first_token_ms=1,
                   usage={"prompt_tokens": 100, "completion_tokens": 20}),
        _assistant("a2", duration_ms=10, first_token_ms=1, usage={"prompt_tokens": 50}),
    ]
    reported = fold_session_stats(_snapshot(entries=entries))
    assert reported["total"]["total_tokens"]["total"] is None
    assert reported["total"]["total_tokens"]["complete"] is False
    assert reported["total"]["total_tokens"]["partial_total"] == 170


def test_compaction_is_listed_separately_and_does_not_reduce_samples() -> None:
    entries = [
        _assistant("a1", duration_ms=100, first_token_ms=1,
                   usage={"prompt_tokens": 1, "completion_tokens": 1}),
        _tool("t1", 300),
        {"kind": "compaction", "id": "c1", "data": {"duration_ms": 5000, "compaction_id": "c1"}},
    ]
    reported = fold_session_stats(_snapshot(entries=entries))
    total = reported["total"]
    assert total["compaction_duration_ms"]["sample_count"] == 1
    assert total["compaction_duration_ms"]["total"] == 5000
    # 压缩不得减少旧的模型/工具样本，也不并入它们的平均。
    assert total["model_requests"]["sample_count"] == 1
    assert total["tool_duration_ms"]["sample_count"] == 1
    assert total["tool_duration_ms"]["total"] == 300


def test_tool_durations_accumulate_and_missing_is_not_zero() -> None:
    entries = [_tool("t1", 300), _tool("t2", 700), _tool("t3", None)]
    reported = fold_session_stats(_snapshot(entries=entries))
    assert reported["total"]["tool_duration_ms"]["total"] == 1000
    assert reported["total"]["tool_duration_ms"]["sample_count"] == 2
    assert reported["total"]["tool_duration_ms"]["value"] == 500.0


def test_deprecated_and_rewound_runs_are_excluded() -> None:
    entries = [
        _assistant("kept", duration_ms=100, first_token_ms=1),
        _assistant("gone", duration_ms=900, first_token_ms=1),
        _assistant("child1", duration_ms=10, first_token_ms=1, loop_name="agent:aa"),
    ]
    annotations = [
        {"kind": "run_timing", "loop_name": "root", "data": {
            "run_id": "r1", "scope": "chat", "anchor_entry_id": "kept",
            "started_at": "2026-01-01T00:00:00+00:00", "duration_ms": 1000, "status": "completed",
        }},
        # anchor 已不在有效条目里 → 这次运行被 rewind 掉。
        {"kind": "run_timing", "loop_name": "root", "data": {
            "run_id": "r2", "scope": "chat", "anchor_entry_id": "rewound",
            "started_at": "2026-01-01T00:00:00+00:00", "duration_ms": 9000, "status": "completed",
        }},
        {"kind": "run_timing", "loop_name": "agent:aa", "data": {
            "run_id": "r3", "scope": "subagent", "anchor_entry_id": "child1",
            "parent_fork_tool_call_id": "call-1",
            "started_at": "2026-01-01T00:00:00+00:00", "duration_ms": 400, "status": "completed",
        }},
        {"kind": "turn_timing", "loop_name": "root", "data": {
            "turn_id": "kept", "first_token_delivery_ms": 20.0,
        }},
    ]
    reported = fold_session_stats(
        _snapshot(
            entries=[entries[0], entries[1]],
            child_entries=[entries[2]],
            annotations=annotations,
            deprecated_ids=frozenset({"gone"}),
        )
    )
    assert reported["main"]["model_requests"]["sample_count"] == 1
    assert reported["subagents"]["model_requests"]["sample_count"] == 1
    assert reported["main"]["chat_turn_duration_ms"]["total"] == 1000
    assert reported["main"]["chat_turn_duration_ms"]["sample_count"] == 1
    assert reported["subagents"]["subagent_run_duration_ms"]["total"] == 400
    assert reported["subagents"]["subagent_run_count"] == 1
    # 首 token 投递延迟与 provider TTFT 分开统计。
    assert reported["main"]["first_token_delivery_ms"]["value"] == 20.0
    assert reported["main"]["ttft_ms"]["value"] == 1.0


def test_only_completed_runs_enter_turn_average() -> None:
    entries = [_assistant("a1", duration_ms=10, first_token_ms=1)]
    annotations = [
        {"kind": "run_timing", "loop_name": "root", "data": {
            "run_id": f"run-{index}", "scope": "chat", "anchor_entry_id": "a1",
            "duration_ms": duration, "status": status,
        }}
        for index, (duration, status) in enumerate(
            [(100, "completed"), (900, "failed"), (500, "paused"), (300, "completed")]
        )
    ]
    reported = fold_session_stats(_snapshot(entries=entries, annotations=annotations))
    assert reported["main"]["chat_turn_duration_ms"]["sample_count"] == 2
    assert reported["main"]["chat_turn_duration_ms"]["value"] == 200.0


def test_total_merges_raw_fractions_instead_of_averaging_averages() -> None:
    entries = [_assistant("m1", duration_ms=100, first_token_ms=100)]
    children = [_assistant("c1", duration_ms=300, first_token_ms=300, loop_name="agent:aa")]
    reported = fold_session_stats(_snapshot(entries=entries, child_entries=children))
    # main=100ms(1 样本) 与 subagents=300ms(1 样本) 的 total 必须是 200ms。
    assert reported["main"]["ttft_ms"]["value"] == 100.0
    assert reported["subagents"]["ttft_ms"]["value"] == 300.0
    assert reported["total"]["ttft_ms"]["value"] == 200.0
    assert reported["total"]["ttft_ms"]["sample_count"] == 2


def test_dedupe_by_persisted_identity() -> None:
    duplicated = _assistant("same-id", duration_ms=100, first_token_ms=10)
    reported = fold_session_stats(_snapshot(entries=[duplicated, dict(duplicated)]))
    assert reported["total"]["model_requests"]["sample_count"] == 1
    assert reported["total"]["model_duration_ms"]["total"] == 100


def test_subagent_samples_are_not_counted_as_main_dialogue() -> None:
    """子智能体条目也挂在同一条分支链上，必须按 loop 分组而不是按链成员关系。"""
    entries = [
        _assistant("r1", duration_ms=1000, first_token_ms=100),
        _tool("t-root", 200),
    ]
    children = [
        _assistant("c1", duration_ms=5000, first_token_ms=500, loop_name="agent:aa"),
        _tool("t-child", 900, loop_name="agent:aa"),
    ]
    annotations = [
        {"kind": "run_timing", "loop_name": "agent:aa", "data": {
            "run_id": "sub-1", "scope": "subagent", "anchor_entry_id": "c1",
            "parent_fork_tool_call_id": "call-1", "duration_ms": 6000,
            "status": "completed",
        }},
    ]
    reported = fold_session_stats(
        _snapshot(entries=entries, child_entries=children, annotations=annotations)
    )
    assert reported["main"]["model_requests"]["sample_count"] == 1
    assert reported["main"]["tool_duration_ms"]["total"] == 200
    assert reported["subagents"]["model_requests"]["sample_count"] == 1
    assert reported["subagents"]["tool_duration_ms"]["total"] == 900
    assert reported["subagents"]["subagent_run_count"] == 1
    assert reported["subagents"]["subagent_run_duration_ms"]["value"] == 6000.0
    assert reported["total"]["model_requests"]["sample_count"] == 2


def test_decode_speed_does_not_require_prompt_tokens() -> None:
    """decode 口径只看正 decode duration 与 completion tokens，缺 prompt 不影响。"""
    entries = [
        _assistant(
            "a1",
            duration_ms=500,
            first_token_ms=100,
            stream_duration_ms=200,
            usage={"completion_tokens": 30},
        )
    ]
    reported = fold_session_stats(_snapshot(entries=entries))
    assert reported["total"]["decode_tokens_per_second"]["value"] == 150.0
    assert reported["total"]["decode_tokens_per_second"]["sample_count"] == 1


def test_deprecated_compaction_does_not_count() -> None:
    """rewind 排除的记录不得再出现在任何合计里，压缩耗时也一样。"""
    entries = [
        _assistant("a1", duration_ms=100, first_token_ms=1),
        {
            "kind": "compaction",
            "id": "c1",
            "data": {"duration_ms": 5000, "compaction_id": "c1"},
        },
    ]
    reported = fold_session_stats(
        _snapshot(entries=entries, deprecated_ids=frozenset({"c1"}))
    )
    assert reported["total"]["compaction_duration_ms"]["total"] == 0
    assert reported["total"]["compaction_duration_ms"]["sample_count"] == 0


def test_turn_timing_delivery_is_branch_filtered() -> None:
    """turn_timing 是 detached 注解：rewind 掉的轮次不得继续拉高投递延迟平均。"""
    entries = [_assistant("kept", duration_ms=100, first_token_ms=1)]
    annotations = [
        {"kind": "turn_timing", "loop_name": "root", "data": {
            "turn_id": "kept", "first_token_delivery_ms": 20.0,
        }},
        {"kind": "turn_timing", "loop_name": "root", "data": {
            "turn_id": "rewound", "first_token_delivery_ms": 900.0,
        }},
    ]
    reported = fold_session_stats(_snapshot(entries=entries, annotations=annotations))
    assert reported["main"]["first_token_delivery_ms"]["value"] == 20.0
    assert reported["main"]["first_token_delivery_ms"]["sample_count"] == 1


def test_tool_result_archive_counts_as_compaction_span() -> None:
    """内联归档路径写的是 tool_result_archive，同样属于上下文压缩耗时。"""
    entries = [
        _assistant("a1", duration_ms=100, first_token_ms=1),
        {
            "kind": "tool_result_archive",
            "id": "ar1",
            "data": {"compaction_id": "c1", "duration_ms": 700,
                     "started_at": "2026-01-01T00:00:00+00:00"},
        },
    ]
    reported = fold_session_stats(_snapshot(entries=entries))
    assert reported["total"]["compaction_duration_ms"]["total"] == 700
    assert reported["total"]["compaction_duration_ms"]["sample_count"] == 1


def test_deprecated_run_anchor_does_not_feed_turn_average() -> None:
    """anchor 被 deprecated 排除的运行不再计入轮平均。"""
    entries = [_assistant("a1", duration_ms=10, first_token_ms=1)]
    annotations = [
        {"kind": "run_timing", "loop_name": "root", "data": {
            "run_id": "kept-run", "scope": "chat", "anchor_entry_id": "a1",
            "duration_ms": 1000, "status": "completed",
        }},
        {"kind": "run_timing", "loop_name": "root", "data": {
            "run_id": "dropped-run", "scope": "chat", "anchor_entry_id": "a1",
            "duration_ms": 9000, "status": "completed",
        }},
    ]
    reported = fold_session_stats(
        _snapshot(entries=entries, annotations=annotations)
    )
    # 两条运行都挂在 a1 上，但 a1 没有被排除，所以两条都算——这里验证的是
    # 「anchor 本身被 deprecated」时才丢弃。
    assert reported["main"]["chat_turn_duration_ms"]["sample_count"] == 2

    dropped = fold_session_stats(
        _snapshot(
            entries=entries,
            annotations=annotations,
            deprecated_ids=frozenset({"a1"}),
        )
    )
    assert dropped["main"]["chat_turn_duration_ms"]["sample_count"] == 0


def test_cache_usage_matches_operational_statistics() -> None:
    from blade_agent.host.llm_usage import cached_tokens

    for fields, expected in [
        ({"prompt_tokens_details": {"cached_tokens": 85}}, 85),
        ({"cached_tokens": 85}, 85),
        ({"prompt_cache_hit_tokens": 85}, 85),
        ({"prompt_tokens_details": {"cached_tokens": 0}, "cached_tokens": 85}, 0),
        ({"cached_tokens": True}, None),
        ({"cached_tokens": -1}, None),
        ({}, None),
    ]:
        usage = {"prompt_tokens": 100, "completion_tokens": 10, **fields}
        result = fold_session_stats(_snapshot(entries=[_assistant("a", usage=usage)]))
        assert cached_tokens(usage) == expected
        assert result["total"]["cache_hit_ratio"]["value"] == (
            None if expected is None else expected / 100
        )
