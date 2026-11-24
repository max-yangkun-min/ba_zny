from blade_agent.host.memory.relevance import should_keep_memory_candidate


def test_candidate_threshold_uses_normalized_similarity() -> None:
    assert not should_keep_memory_candidate(None, kind="similarity", min_similarity=0)
    assert not should_keep_memory_candidate(0.2, kind="similarity", min_similarity=0.3)
    assert should_keep_memory_candidate(0.3, kind="similarity", min_similarity=0.3)
    assert should_keep_memory_candidate(-1, kind="similarity", min_similarity=0)
    assert not should_keep_memory_candidate(2, kind="similarity", min_similarity=1.1)
