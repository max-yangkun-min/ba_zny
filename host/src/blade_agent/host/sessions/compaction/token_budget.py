from __future__ import annotations

import json
from typing import Any

from .types import CompactionConfig

SAFETY_FACTOR = 1.3


def rough_estimate(messages: list[dict[str, Any]]) -> int:
    if not messages:
        return 0
    serialized = json.dumps(messages, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    return max(1, int(len(serialized) / 4 * SAFETY_FACTOR))


def find_last_usage_baseline(
    history_entries: list[dict[str, Any]],
) -> tuple[int, int] | None:
    for index in range(len(history_entries) - 1, -1, -1):
        entry = history_entries[index]
        if entry.get("kind") != "message":
            continue
        message = entry.get("message")
        if not isinstance(message, dict) or message.get("role") != "assistant":
            continue
        usage = message.get("_usage")
        if not isinstance(usage, dict):
            continue
        prompt_tokens = usage.get("prompt_tokens")
        if isinstance(prompt_tokens, int) and prompt_tokens > 0:
            return prompt_tokens, index
    return None


def estimate_tokens(
    llm_messages: list[dict[str, Any]],
    *,
    history_entries: list[dict[str, Any]] | None = None,
) -> int:
    if not llm_messages:
        return 0
    if not history_entries:
        return rough_estimate(llm_messages)

    baseline = find_last_usage_baseline(history_entries)
    if baseline is None:
        return rough_estimate(llm_messages)

    baseline_tokens, baseline_index = baseline
    delta_messages = _delta_messages_after_baseline(llm_messages, history_entries, baseline_index)
    if delta_messages is None:
        return rough_estimate(llm_messages)
    return baseline_tokens + rough_estimate(delta_messages)


def should_compact(
    llm_messages: list[dict[str, Any]],
    config: CompactionConfig,
    *,
    history_entries: list[dict[str, Any]] | None = None,
) -> bool:
    if not config.enabled:
        return False
    return estimate_tokens(llm_messages, history_entries=history_entries) > config.trigger_threshold


def _delta_messages_after_baseline(
    llm_messages: list[dict[str, Any]],
    history_entries: list[dict[str, Any]],
    baseline_index: int,
) -> list[dict[str, Any]] | None:
    """
    返回基线（某条 assistant）之后的 LLM 消息增量。

    不能用"内容相等 + 从后向前找"的锚定方式：相同短文本（例如多次"好的"）会误锚到错的那次，
    把中间的消息丢进"基线之前"，导致 token 估算偏低。

    正确做法：按 history_entries 从 baseline_index+1 之后计数"LLM 可见"消息数量 n，
    直接取 llm_messages 末尾 n 条作为增量。前提：llm_messages 的尾部顺序与 history_entries
    的 LLM 可见条目顺序一致（ContextBuilder 保证这一点）。
    """
    delta_count = 0
    for entry in history_entries[baseline_index + 1 :]:
        if entry.get("kind") not in {"message", "planning_summary", "compaction"}:
            continue
        message = entry.get("message")
        if isinstance(message, dict):
            delta_count += 1
    if delta_count > len(llm_messages):
        return None
    if delta_count == 0:
        return []
    return llm_messages[-delta_count:]
def _same_message(left: dict[str, Any], right: dict[str, Any]) -> bool:
    return (
        left.get("role") == right.get("role")
        and left.get("content") == right.get("content")
        and left.get("tool_call_id") == right.get("tool_call_id")
        and left.get("name") == right.get("name")
    )
