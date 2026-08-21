from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable

from .token_budget import rough_estimate
from .types import CompactionConfig, CompactionSkipped


@dataclass(frozen=True, slots=True)
class CutPoint:
    keep_from_index: int
    tokens_kept: int
    tokens_to_summarize: int
    tokens_before: int


def find_cut_point(
    messages: list[dict[str, Any]],
    config: CompactionConfig,
    *,
    count_tokens: Callable[[list[dict[str, Any]]], int] | None = None,
    active_context_messages: list[dict[str, Any]] | None = None,
) -> CutPoint:
    count = count_tokens or (
        lambda items: rough_estimate(items, supports_vision=config.supports_vision)
    )
    user_indices = [
        index
        for index, message in enumerate(messages)
        if message.get("role") == "user" and not message.get("_context")
    ]
    if len(user_indices) < 2:
        raise CompactionSkipped("history too short")

    turns = _turn_ranges(messages, user_indices)
    total_before = count(messages)
    kept_ranges: list[tuple[int, int]] = []
    tokens_kept = 0

    # Try the newest suffix first.  The candidate budget is the actual model
    # visible suffix plus only the active Context entries that will be folded
    # out and rehydrated.  Context already in the suffix is deliberately not
    # counted a second time.
    for start, end in reversed(turns):
        candidate_ranges = [(start, end), *kept_ranges]
        candidate_start = min(item[0] for item in candidate_ranges)
        candidate_kept = messages[candidate_start:]
        candidate_post_history = _with_rehydrated_context(
            candidate_kept,
            messages[:candidate_start],
            active_context_messages or [],
        )
        candidate_tokens = count(candidate_post_history)
        if not kept_ranges or candidate_tokens <= config.target_kept_budget:
            kept_ranges = candidate_ranges
            tokens_kept = candidate_tokens
            continue
        break

    keep_from_index = min(start for start, _ in kept_ranges)
    if keep_from_index <= 0:
        raise CompactionSkipped("history too short")

    tokens_to_summarize = count(messages[:keep_from_index])
    return CutPoint(
        keep_from_index=keep_from_index,
        tokens_kept=tokens_kept,
        tokens_to_summarize=tokens_to_summarize,
        tokens_before=total_before,
    )


def _with_rehydrated_context(
    kept_messages: list[dict[str, Any]],
    cut_prefix: list[dict[str, Any]],
    active_context_messages: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    kept_ids = {
        entry_id
        for message in kept_messages
        if isinstance((entry_id := message.get("_entry_id")), str)
    }
    prefix_ids = {
        entry_id
        for message in cut_prefix
        if isinstance((entry_id := message.get("_entry_id")), str)
    }
    rehydrated = [
        message
        for message in active_context_messages
        if (
            isinstance(message.get("_entry_id"), str)
            and message["_entry_id"] in prefix_ids
            and message["_entry_id"] not in kept_ids
        )
    ]
    return [*kept_messages, *rehydrated]


def _turn_ranges(
    messages: list[dict[str, Any]],
    user_indices: list[int],
) -> list[tuple[int, int]]:
    ranges: list[tuple[int, int]] = []
    for position, start in enumerate(user_indices):
        end = user_indices[position + 1] if position + 1 < len(user_indices) else len(messages)
        ranges.append((start, end))
    return ranges
