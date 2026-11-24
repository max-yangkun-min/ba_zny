"""Relevance threshold for lexical memory candidates."""

from typing import Literal


def should_keep_memory_candidate(
    raw_score: float | int | None,
    *,
    kind: Literal["similarity"],
    min_similarity: float,
) -> bool:
    """Return whether a candidate passes the normalized relevance threshold."""
    if raw_score is None:
        return False
    return max(0.0, min(1.0, float(raw_score))) >= min_similarity
