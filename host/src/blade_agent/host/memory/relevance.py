"""Relevance score helpers for external memory backends."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal


VectorScoreKind = Literal["similarity", "cosine_distance", "l2_distance"]


@dataclass(frozen=True)
class NormalizedMemoryScore:
    """A backend-native score converted to similarity semantics."""

    raw_score: float
    similarity: float


def normalize_vector_score(
    raw_score: float | int | None,
    *,
    kind: VectorScoreKind,
) -> NormalizedMemoryScore | None:
    """Normalize vector-store scores so higher always means more relevant.

    Chroma returns distances where lower is better, but mem0 2.x currently
    treats those values as similarity scores in its ranking layer.  Keep this
    adapter-side conversion explicit so blade-agent relevance checks do not
    depend on mem0's provider-specific score semantics.
    """
    if raw_score is None:
        return None

    value = float(raw_score)
    if kind == "similarity":
        similarity = value
    elif kind == "cosine_distance":
        similarity = 1.0 - value
    elif kind == "l2_distance":
        similarity = 1.0 / (1.0 + max(value, 0.0))
    else:
        raise ValueError(f"Unsupported vector score kind: {kind}")

    return NormalizedMemoryScore(
        raw_score=value,
        similarity=max(0.0, min(1.0, similarity)),
    )


def should_keep_memory_candidate(
    raw_score: float | int | None,
    *,
    kind: VectorScoreKind,
    min_similarity: float,
) -> bool:
    """Return whether a candidate passes the normalized relevance threshold."""
    normalized = normalize_vector_score(raw_score, kind=kind)
    if normalized is None:
        return False
    return normalized.similarity >= min_similarity
