"""全会话统计：把一次一致的历史快照折叠成耗时与用量指标。

- `load_session_stats_snapshot` 负责取数（有 IO，只读 metadata）。
- `fold_session_stats` 是纯函数：不读磁盘、不访问 DB，便于用固定输入回归。

每个指标自带样本数与原始分子分母；`total` 合并两组的原始分子分母后重新求平均，
不平均两个平均数。缺少样本返回 None，不用 0 冒充未知。口径见 #2581 D1。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Iterable

from blade_agent.core.protocols.history import HistoryStore

#: 需要求平均的指标：分子、分母、是否同时返回合计。
_RATIO_METRICS: dict[str, tuple[str, str, bool]] = {
    "model_duration_ms": ("model_duration_total_ms", "model_duration_samples", True),
    "tool_duration_ms": ("tool_duration_total_ms", "tool_samples", True),
    "ttft_ms": ("ttft_total_ms", "ttft_samples", False),
    "first_token_delivery_ms": ("delivery_total_ms", "delivery_samples", False),
    "chat_turn_duration_ms": ("chat_run_total_ms", "chat_run_samples", True),
    "subagent_run_duration_ms": ("subagent_run_total_ms", "subagent_run_samples", True),
}

_COUNTERS = {
    "request_count",
    "success_count",
    "error_count",
    "cancelled_count",
    "running_count",
    "usage_samples",
    "cache_samples",
    "decode_tokens",
    "decode_ms",
    "compaction_total_ms",
    "compaction_samples",
    "subagent_run_count",
    "prompt_tokens_total",
    "completion_tokens_total",
    "cached_tokens_total",
    "prompt_tokens_samples",
    "completion_samples",
    "decode_samples",
    "cached_prompt_tokens_total",
}


@dataclass(frozen=True, slots=True)
class SessionStatsSnapshot:
    """一次一致的历史快照 + 分支身份。"""

    branch_tip: str | None
    #: 当前有效分支上的条目（不含父链之外的分支）。
    entries: list[dict[str, Any]] = field(default_factory=list)
    #: 挂在分支条目上的子 loop 条目。
    child_entries: list[dict[str, Any]] = field(default_factory=list)
    annotations: list[dict[str, Any]] = field(default_factory=list)
    deprecated_ids: frozenset[str] = frozenset()


def _non_negative(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if value < 0:
        return None
    return float(value)


def _new_counters() -> dict[str, float]:
    return {key: 0.0 for key in _COUNTERS} | {
        numerator: 0.0 for numerator, _, _ in _RATIO_METRICS.values()
    } | {
        denominator: 0.0 for _, denominator, _ in _RATIO_METRICS.values()
    }


def _messages(entries: Iterable[dict[str, Any]], role: str) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    for entry in entries:
        if str(entry.get("kind") or "message") != "message":
            continue
        message = entry.get("message")
        if not isinstance(message, dict):
            continue
        if str(message.get("role") or "") != role:
            continue
        found.append(message)
    return found


def _usage_tokens(usage: dict[str, Any]) -> tuple[float | None, float | None, float | None]:
    prompt = _non_negative(usage.get("prompt_tokens"))
    completion = _non_negative(usage.get("completion_tokens"))
    cached = _non_negative(
        usage.get("cached_tokens", usage.get("prompt_cache_hit_tokens"))
    )
    return prompt, completion, cached


def _accumulate_entries(
    counters: dict[str, float], entries: list[dict[str, Any]]
) -> None:
    for message in _messages(entries, "assistant"):
        duration_ms = _non_negative(message.get("_duration_ms"))
        first_token_ms = _non_negative(message.get("_first_token_ms"))
        stream_duration_ms = _non_negative(message.get("_stream_duration_ms"))
        interrupted = message.get("_interrupted") is True
        failed = message.get("_error") is True

        # usage 与耗时各自独立缺省：没有用量不影响已有耗时，反之亦然。
        usage = message.get("_usage")
        prompt = completion = None
        if isinstance(usage, dict):
            counters["usage_samples"] += 1
            prompt, completion, cached = _usage_tokens(usage)
            if prompt is not None:
                counters["prompt_tokens_total"] += prompt
                counters["prompt_tokens_samples"] += 1
            if completion is not None:
                counters["completion_tokens_total"] += completion
                counters["completion_samples"] += 1
            if cached is not None and prompt is not None:
                counters["cached_tokens_total"] += cached
                counters["cached_prompt_tokens_total"] += prompt
                counters["cache_samples"] += 1

        # 旧消息只有 usage 时不能据此编造请求状态，也不算请求样本。
        if duration_ms is None and first_token_ms is None:
            continue
        counters["request_count"] += 1
        if interrupted:
            counters["cancelled_count"] += 1
        elif failed:
            counters["error_count"] += 1
        elif duration_ms is None:
            counters["running_count"] += 1
        else:
            counters["success_count"] += 1

        if duration_ms is not None:
            counters["model_duration_total_ms"] += duration_ms
            counters["model_duration_samples"] += 1

        # TTFT / 解码只取成功且有完整输出的请求。
        if interrupted or failed or duration_ms is None or first_token_ms is None:
            continue
        counters["ttft_total_ms"] += first_token_ms
        counters["ttft_samples"] += 1
        # 解码速度的口径只看正 decode duration 与有效 completion tokens；
        # 缺 prompt 不影响这条指标（#2581 D1 指标口径）。
        if (
            stream_duration_ms is not None
            and stream_duration_ms > 0
            and completion is not None
        ):
            counters["decode_tokens"] += completion
            counters["decode_ms"] += stream_duration_ms
            counters["decode_samples"] += 1

    for message in _messages(entries, "tool"):
        duration_ms = _non_negative(message.get("_duration_ms"))
        if duration_ms is None:
            continue
        counters["tool_duration_total_ms"] += duration_ms
        counters["tool_samples"] += 1


def _accumulate_compaction(
    counters: dict[str, float], entries: Iterable[dict[str, Any]]
) -> None:
    """压缩耗时单列：不并入模型/工具样本。

    `tool_result_archive` 是内联归档路径写下的压缩记录，同样属于"上下文压缩"。
    """
    for entry in entries:
        if str(entry.get("kind") or "") not in {"compaction", "tool_result_archive"}:
            continue
        data = entry.get("data")
        if not isinstance(data, dict):
            continue
        duration_ms = _non_negative(data.get("duration_ms"))
        if duration_ms is None:
            continue
        counters["compaction_total_ms"] += duration_ms
        counters["compaction_samples"] += 1


def _accumulate_runs(
    counters: dict[str, float],
    annotations: Iterable[dict[str, Any]],
    *,
    scope: str,
    valid_ids: set[str],
    deprecated_ids: frozenset[str],
) -> None:
    for annotation in annotations:
        if str(annotation.get("kind") or "") != "run_timing":
            continue
        data = annotation.get("data")
        if not isinstance(data, dict) or str(data.get("scope") or "") != scope:
            continue
        anchor = str(data.get("anchor_entry_id") or "")
        # anchor 不在有效条目集合里、或已被 deprecated 排除 = 这次运行已不可达。
        if anchor and (anchor not in valid_ids or anchor in deprecated_ids):
            continue
        if scope == "subagent":
            counters["subagent_run_count"] += 1
        # 平均每轮耗时只取完整成功结束的运行段。
        if str(data.get("status") or "") != "completed":
            continue
        duration_ms = _non_negative(data.get("duration_ms"))
        if duration_ms is None:
            continue
        if scope == "chat":
            counters["chat_run_total_ms"] += duration_ms
            counters["chat_run_samples"] += 1
        else:
            counters["subagent_run_total_ms"] += duration_ms
            counters["subagent_run_samples"] += 1


def _accumulate_delivery(
    counters: dict[str, float],
    annotations: Iterable[dict[str, Any]],
    *,
    valid_ids: set[str],
) -> None:
    """首 token 投递延迟来自 turn_timing 注解，不叠加到 provider TTFT。

    `turn_timing` 是 detached 注解，不带分支信息，只认 `turn_id` 是否仍在当前
    有效条目集合里——rewind 掉的轮次不得继续拉高这条平均（#2581 I7）。
    """
    for annotation in annotations:
        if str(annotation.get("kind") or "") != "turn_timing":
            continue
        data = annotation.get("data")
        if not isinstance(data, dict):
            continue
        turn_id = str(data.get("turn_id") or "")
        if turn_id and turn_id not in valid_ids:
            continue
        value = _non_negative(data.get("first_token_delivery_ms"))
        if value is None:
            continue
        counters["delivery_total_ms"] += value
        counters["delivery_samples"] += 1


def _ratio(numerator: float, denominator: float) -> float | None:
    if denominator <= 0:
        return None
    return numerator / denominator


def _summarize(counters: dict[str, float], *, has_full_usage: bool) -> dict[str, Any]:
    """原始分子分母 → 对外指标。前端只做格式化。"""
    requests = int(counters["request_count"])
    metrics: dict[str, Any] = {
        "model_requests": {
            "value": requests or None,
            "sample_count": requests,
            "success": int(counters["success_count"]),
            "error": int(counters["error_count"]),
            "cancelled": int(counters["cancelled_count"]),
            "running": int(counters["running_count"]),
        },
        # 累加口径：并行与嵌套可能重复覆盖同一段墙钟时间。
        **{
            key: _ratio_metric(counters, numerator, denominator, with_total)
            for key, (numerator, denominator, with_total) in _RATIO_METRICS.items()
        },
        "compaction_duration_ms": {
            "total": counters["compaction_total_ms"],
            "value": _ratio(counters["compaction_total_ms"], counters["compaction_samples"]),
            "sample_count": int(counters["compaction_samples"]),
        },
        "decode_tokens_per_second": {
            # Σtokens / (Σdecode_ms / 1000)：不平均各请求 tok/s。
            "value": _ratio(counters["decode_tokens"] * 1000.0, counters["decode_ms"]),
            "sample_count": int(counters["decode_samples"]),
        },
        "prompt_tokens": {
            "total": counters["prompt_tokens_total"],
            "sample_count": int(counters["prompt_tokens_samples"]),
        },
        "completion_tokens": {
            "total": counters["completion_tokens_total"],
            "sample_count": int(counters["completion_samples"]),
        },
        "total_tokens": {
            "total": (
                counters["prompt_tokens_total"] + counters["completion_tokens_total"]
                if has_full_usage
                else None
            ),
            "partial_total": counters["prompt_tokens_total"]
            + counters["completion_tokens_total"],
            "sample_count": int(counters["usage_samples"]),
            "complete": has_full_usage,
        },
        "cache_hit_ratio": {
            "value": _ratio(
                counters["cached_tokens_total"], counters["cached_prompt_tokens_total"]
            ),
            "sample_count": int(counters["cache_samples"]),
        },
        "subagent_run_count": int(counters["subagent_run_count"]),
    }
    return metrics


def _ratio_metric(
    counters: dict[str, float],
    numerator_key: str,
    denominator_key: str,
    with_total: bool,
) -> dict[str, Any]:
    numerator = counters[numerator_key]
    denominator = counters[denominator_key]
    out: dict[str, Any] = {
        "value": _ratio(numerator, denominator),
        "sample_count": int(denominator),
    }
    if with_total:
        out["total"] = numerator
    return out


def _add_counters(left: dict[str, float], right: dict[str, float]) -> dict[str, float]:
    return {key: left.get(key, 0.0) + right.get(key, 0.0) for key in set(left) | set(right)}


def _dedupe(entries: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """按持久化身份去重，不凭内容相同去重。"""
    seen: set[str] = set()
    deduped: list[dict[str, Any]] = []
    for entry in entries:
        entry_id = str(entry.get("id") or "")
        if entry_id:
            if entry_id in seen:
                continue
            seen.add(entry_id)
        deduped.append(entry)
    return deduped


def _group_counters(
    entries: list[dict[str, Any]],
    annotations: list[dict[str, Any]],
    deprecated_ids: frozenset[str],
    *,
    scope: str,
    valid_anchor_ids: frozenset[str],
) -> dict[str, float]:
    """一个分组的原始计数器。压缩记录只单列耗时，不进模型/工具样本。

    `deprecated_ids` 对模型、工具和压缩耗时一律生效：rewind / what-if 重跑排除掉
    的记录不得再出现在任何合计里（#2581 I7）。
    """
    all_entries = _dedupe(entries)
    valid_ids = {str(entry.get("id") or "") for entry in all_entries} | valid_anchor_ids
    kept = [
        entry
        for entry in all_entries
        if str(entry.get("id") or "") not in deprecated_ids
    ]
    counters = _new_counters()
    _accumulate_entries(counters, [e for e in kept if str(e.get("kind") or "") != "compaction"])
    _accumulate_compaction(counters, kept)
    _accumulate_runs(
        counters,
        annotations,
        scope=scope,
        valid_ids=valid_ids,
        deprecated_ids=deprecated_ids,
    )
    if scope == "chat":
        # 首 token 投递延迟只属于主对话的模型请求，并且同样只能统计当前有效分支
        # 上的轮次。
        _accumulate_delivery(counters, annotations, valid_ids=valid_ids)
    return counters


def _has_full_usage(entries: list[dict[str, Any]]) -> bool:
    """token 完整总量只在每条计入 usage 的请求都同时可知 prompt/completion 时才展示。"""
    samples = 0
    for message in _messages(entries, "assistant"):
        usage = message.get("_usage")
        if not isinstance(usage, dict):
            continue
        samples += 1
        prompt, completion, _ = _usage_tokens(usage)
        if prompt is None or completion is None:
            return False
    return samples > 0


def fold_session_stats(
    snapshot: SessionStatsSnapshot,
    *,
    as_of: str | None = None,
) -> dict[str, Any]:
    """纯折叠：不读磁盘、不访问 DB。"""
    # 所有指标使用同一组有效样本，包括用量完整性和 detached 注解的关联。
    main_entries = _dedupe(
        entry for entry in snapshot.entries
        if str(entry.get("id") or "") not in snapshot.deprecated_ids
    )
    child_entries = _dedupe(
        entry for entry in snapshot.child_entries
        if str(entry.get("id") or "") not in snapshot.deprecated_ids
    )
    # run_timing 的 anchor 既可能是 root 条目也可能是子 loop 条目，可达性判定
    # 用两组条目的并集。
    anchor_ids = frozenset(
        str(entry.get("id") or "")
        for entry in [*main_entries, *child_entries]
        if entry.get("id")
    )
    main = _group_counters(
        main_entries,
        list(snapshot.annotations),
        snapshot.deprecated_ids,
        scope="chat",
        valid_anchor_ids=anchor_ids,
    )
    # 子智能体的运行区间挂在父条目的注解上，按 subagent 分组统计。
    subagents = _group_counters(
        child_entries,
        list(snapshot.annotations),
        snapshot.deprecated_ids,
        scope="subagent",
        valid_anchor_ids=anchor_ids,
    )
    # total 合并原始分子分母后计算，不平均两个平均数。
    total = _add_counters(main, subagents)
    return {
        "branch_tip": snapshot.branch_tip,
        "as_of": as_of or datetime.now(timezone.utc).isoformat(),
        "main": _summarize(main, has_full_usage=_has_full_usage(main_entries)),
        "subagents": _summarize(subagents, has_full_usage=_has_full_usage(child_entries)),
        "total": _summarize(
            total,
            has_full_usage=_has_full_usage([*main_entries, *child_entries]),
        ),
    }


def load_session_stats_snapshot(
    store: HistoryStore,
    branch_tip: str | None,
) -> SessionStatsSnapshot:
    """取一次一致快照。只有这里可能产生 IO。"""
    from blade_agent.host.projections._history_dispatch import visible_history_entries

    entries = visible_history_entries(store, branch_tip)
    read_annotations: Any = getattr(store, "annotations", None)
    read_deprecated: Any = getattr(store, "deprecated_ids", None)
    # 按 loop 分组，而不是按是否在分支链上：子智能体的条目同样挂在分支链里
    # （fork 写入推进同一个 branch tip），用链成员关系会把子样本算进主对话。
    return SessionStatsSnapshot(
        branch_tip=branch_tip,
        entries=[
            entry
            for entry in entries
            if str(entry.get("loop_name") or "root") == "root"
        ],
        child_entries=[
            entry
            for entry in entries
            if str(entry.get("loop_name") or "root") != "root"
        ],
        annotations=(
            [dict(item) for item in read_annotations()]  # type: ignore[union-attr]
            if callable(read_annotations)
            else []
        ),
        deprecated_ids=(
            frozenset(str(item) for item in read_deprecated(branch_tip=branch_tip))  # type: ignore[union-attr]
            if callable(read_deprecated)
            else frozenset()
        ),
    )
