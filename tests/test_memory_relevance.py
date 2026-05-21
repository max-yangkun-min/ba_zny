"""Regression tests for external memory relevance score normalization."""

from blade_agent.host.memory import (
    normalize_vector_score,
    should_keep_memory_candidate,
)


def test_chroma_l2_distance_is_converted_to_similarity() -> None:
    relevant = normalize_vector_score(0.3990100622177124, kind="l2_distance")
    unrelated = normalize_vector_score(1.4294376373291016, kind="l2_distance")

    assert relevant is not None
    assert unrelated is not None
    assert relevant.similarity > unrelated.similarity
    assert relevant.similarity == 1.0 / (1.0 + relevant.raw_score)
    assert unrelated.similarity == 1.0 / (1.0 + unrelated.raw_score)


def test_chroma_distance_above_one_is_not_treated_as_perfect_match() -> None:
    normalized = normalize_vector_score(1.3079322576522827, kind="l2_distance")

    assert normalized is not None
    assert normalized.similarity < 0.5


def test_similarity_scores_keep_existing_semantics() -> None:
    normalized = normalize_vector_score(0.82, kind="similarity")

    assert normalized is not None
    assert normalized.similarity == 0.82


def test_cosine_distance_scores_are_inverted() -> None:
    good = normalize_vector_score(0.1, kind="cosine_distance")
    bad = normalize_vector_score(1.4, kind="cosine_distance")

    assert good is not None
    assert bad is not None
    assert good.similarity == 0.9
    assert bad.similarity == 0.0


def test_candidate_threshold_uses_normalized_similarity() -> None:
    assert should_keep_memory_candidate(
        0.3990100622177124,
        kind="l2_distance",
        min_similarity=0.7,
    )
    assert not should_keep_memory_candidate(
        1.4294376373291016,
        kind="l2_distance",
        min_similarity=0.7,
    )
    assert not should_keep_memory_candidate(
        None,
        kind="l2_distance",
        min_similarity=0.1,
    )
