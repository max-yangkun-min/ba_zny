from __future__ import annotations

from typing import Any

import pytest

from blade_agent.host.projections import ProjectionBuilder, TurnKind


class _FakeHistoryStore:
    def __init__(self, entries: list[dict[str, Any]]) -> None:
        self._entries = entries

    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        del branch_tip
        return list(self._entries)


def _compaction_entry(
    *,
    content: str = "<compaction-summary>\nsummary\n</compaction-summary>",
    data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "id": "entry-compaction-1",
        "kind": "compaction",
        "loop_name": "root",
        "message": {"role": "user", "content": content},
        "data": {
            "compaction_id": "cmp-1",
            "archived_files": [{"relative_path": "archive/cmp-1/a.json"}],
            "tokens_before": 100,
            "tokens_after": 40,
            "saved_ratio": 0.6,
            "trigger": "auto",
            **(data or {}),
        },
    }


def test_projection_builder_builds_standalone_compaction_turn_from_history() -> None:
    turns = ProjectionBuilder().from_history(_FakeHistoryStore([_compaction_entry()]))

    assert len(turns) == 1
    assert turns[0].kind == TurnKind.COMPACTION
    assert turns[0].turn_id == "compaction:cmp-1"
    assert turns[0].compaction_id == "cmp-1"
    assert turns[0].role == "system"


def test_projection_builder_compaction_summary_preview_strips_tags_and_truncates() -> None:
    preview_source = "A" * 120 + "\n" + "B" * 120
    turns = ProjectionBuilder().from_history(
        _FakeHistoryStore(
            [
                _compaction_entry(
                    content=f"<compaction-summary>\n{preview_source}\n</compaction-summary>"
                )
            ]
        )
    )

    assert turns[0].summary_preview == ("A" * 120 + " " + "B" * 79)
    assert len(turns[0].summary_preview or "") == 200


def test_projection_builder_compaction_saved_ratio_is_computed_from_token_counts() -> None:
    turns = ProjectionBuilder().from_history(
        _FakeHistoryStore(
            [
                _compaction_entry(
                    data={"tokens_before": 120, "tokens_after": 30, "saved_ratio": 0.1}
                )
            ]
        )
    )

    assert turns[0].saved_ratio == pytest.approx(0.75)


@pytest.mark.parametrize("trigger", ["auto", "manual", "forced_retry"])
def test_projection_builder_compaction_trigger_passthrough(trigger: str) -> None:
    turns = ProjectionBuilder().from_history(
        _FakeHistoryStore([_compaction_entry(data={"trigger": trigger})])
    )

    assert turns[0].trigger == trigger


def test_projection_builder_compaction_archived_count_defaults_to_zero() -> None:
    turns = ProjectionBuilder().from_history(
        _FakeHistoryStore([_compaction_entry(data={"archived_files": []})])
    )

    assert turns[0].archived_count == 0
