from __future__ import annotations

from typing import Any

from blade_agent.host.projections import ProjectionBuilder, TurnKind


class _FakeHistoryStore:
    def __init__(self, entries: list[dict[str, Any]]) -> None:
        self._entries = entries

    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        del branch_tip
        return list(self._entries)


def test_projection_builder_uses_user_display_content_when_present() -> None:
    turns = ProjectionBuilder().from_history(
        _FakeHistoryStore(
            [
                {
                    "id": "user-1",
                    "kind": "message",
                    "loop_name": "root",
                    "message": {
                        "role": "user",
                        "content": "<system-reminder>use tool</system-reminder>\n\nhello",
                        "_display_content": "hello",
                    },
                }
            ]
        )
    )

    assert turns[0].blocks[0].content == "hello"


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


def test_projection_builder_metadata_only_failed_compaction_defaults_fallback_false() -> (
    None
):
    turns = ProjectionBuilder().from_history(
        _FakeHistoryStore(
            [
                {
                    "id": "failed-compaction",
                    "kind": "compaction",
                    "loop_name": "root",
                    "data": {
                        "compaction_id": "cmp-failed",
                        "status": "failed",
                        "failure_reason": "无需整理",
                    },
                }
            ]
        )
    )

    assert len(turns) == 1
    assert turns[0].status == "failed"
    assert turns[0].failure_reason == "无需整理"
    assert turns[0].fallback_applied is False


def test_projection_builder_compaction_summary_preview_strips_tags_and_truncates() -> (
    None
):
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


def test_projection_builder_builds_inline_archive_turn_from_history() -> None:
    turns = ProjectionBuilder().from_history(
        _FakeHistoryStore(
            [
                {
                    "id": "archive-1",
                    "kind": "tool_result_archive",
                    "loop_name": "root",
                    "data": {
                        "compaction_id": "cmp-inline",
                        "archived_files": [
                            {
                                "relative_path": ".agent/artifacts/cmp-inline/read-1.json"
                            },
                            {
                                "relative_path": ".agent/artifacts/cmp-inline/read-2.json"
                            },
                        ],
                        "tokens_before": 1000,
                        "tokens_after": 100,
                        "trigger": "auto",
                    },
                }
            ]
        )
    )

    assert len(turns) == 1
    assert turns[0].kind == TurnKind.COMPACTION
    assert turns[0].compaction_id == "cmp-inline"
    assert turns[0].summary_preview == "已归档 2 个大型工具结果。"
    assert turns[0].archived_count == 2
