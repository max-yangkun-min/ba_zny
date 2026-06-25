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
) -> CutPoint:
    count = count_tokens or (
        lambda items: rough_estimate(items, supports_vision=config.supports_vision)
    )
    user_indices = [index for index, message in enumerate(messages) if message.get("role") == "user"]
    if len(user_indices) < 2:
        raise CompactionSkipped("history too short")

    turns = _turn_ranges(messages, user_indices)
    total_before = count(messages)
    kept_ranges: list[tuple[int, int]] = []
    tokens_kept = 0

    for start, end in reversed(turns):
        turn_messages = messages[start:end]
        turn_tokens = count(turn_messages)
        if not kept_ranges:
            kept_ranges.append((start, end))
            tokens_kept += turn_tokens
            continue
        if tokens_kept + turn_tokens > config.target_kept_budget:
            break
        kept_ranges.append((start, end))
        tokens_kept += turn_tokens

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


def _turn_ranges(
    messages: list[dict[str, Any]],
    user_indices: list[int],
) -> list[tuple[int, int]]:
    ranges: list[tuple[int, int]] = []
    for position, start in enumerate(user_indices):
        end = user_indices[position + 1] if position + 1 < len(user_indices) else len(messages)
        ranges.append((start, end))
    return ranges
