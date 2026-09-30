"""Keep the Go model-history fixture anchored to Python ContextBuilder."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from blade_agent.host.sessions.context import ContextBuilder

FIXTURE = Path(__file__).resolve().parents[1] / "ba/internal/runner/loop/testdata/model_history.json"


class _Store:
    def __init__(self, entries: list[dict[str, Any]]) -> None:
        self.raw = entries

    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        return self.raw

    def all_entries(self) -> list[dict[str, Any]]:
        return self.raw

    def deprecated_ids(self, *, branch_tip: str | None = None) -> frozenset[str]:
        result: set[str] = set()
        for entry in self.raw:
            if entry["kind"] == "mark_deprecated":
                result.update(entry["entry_ids"])
            elif entry["kind"] == "restore_deprecated":
                result.difference_update(entry["entry_ids"])
        return frozenset(result)


def test_go_history_fixture_matches_python() -> None:
    fixture = json.loads(FIXTURE.read_text())
    for case in fixture["root"]:
        actual = ContextBuilder(_Store(case["entries"])).build_llm_context()
        assert actual == case["expected"], case["name"]
    child = fixture["child"]
    for loop_name in (child["loop_name"], "workflow:step"):
        entries = [
            {**entry, "loop_name": loop_name} if entry["loop_name"] == child["loop_name"] else entry
            for entry in child["entries"]
        ]
        actual = ContextBuilder(_Store(entries)).build_child_llm_context(
            child_loop_name=loop_name,
            parent_history_snapshot=child["parent_history_snapshot"],
            initial_user_prompt=child["prompt"],
        )
        assert actual == child["expected"], loop_name
