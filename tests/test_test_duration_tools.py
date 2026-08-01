from __future__ import annotations

import pytest

from scripts.compact_test_durations import MAX_NODE_ID_LENGTH, normalize_durations


def test_normalize_durations_filters_fast_tests_and_rounds_values() -> None:
    assert normalize_durations({"slow": 0.123456789, "fast": 0.01}) == {
        "slow": 0.123457
    }


def test_normalize_durations_rejects_oversized_node_ids() -> None:
    oversized_node_id = "x" * (MAX_NODE_ID_LENGTH + 1)

    with pytest.raises(ValueError, match="add a short explicit parametrization id"):
        normalize_durations({oversized_node_id: 0.01})
