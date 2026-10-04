"""Small shared inputs, with model Context and UI expectations kept separate."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest

from blade_agent.host.prompting.context_projector import ContextProjector
from blade_agent.host.prompting.types import (
    Absent,
    AssembledContext,
    ContextSource,
    ContextValue,
    Present,
    Unavailable,
)
from blade_agent.host.sessions import ContextBuilder

FIXTURES = Path(__file__).resolve().parents[2] / "ba/internal/runner/testdata"


class Store:
    def __init__(self, entries: list[dict[str, Any]]) -> None:
        self.records = entries

    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        return self.records


def load(name: str) -> dict[str, Any]:
    return json.loads((FIXTURES / name).read_text())


def check_context(fixture: dict[str, Any]) -> None:
    entries: list[dict[str, Any]] = []
    for step in fixture["steps"]:
        if step.get("compact"):
            entries.append(
                {
                    "id": "summary",
                    "kind": "compaction",
                    "loop_name": "root",
                    "message": {"role": "assistant", "content": "synthetic summary"},
                }
            )
        atoms = []
        for atom in step["atoms"]:
            value = atom.get("value")
            result = (
                Present(
                    ContextValue(
                        content=value["content"],
                        source=ContextSource(**value["source"]),
                        display=value["display"],
                    )
                )
                if value
                else Unavailable(atom["error_code"])
                if atom["status"] == "unavailable"
                else Absent()
            )
            atoms.append(
                AssembledContext(
                    name=atom["name"],
                    order=atom["order"],
                    result=result,
                    update_format=atom["update_format"],
                    injection_policy=atom["injection_policy"],
                )
            )
        projection = ContextProjector().project(
            session_id="fixture",
            expected=tuple(atoms),
            branch_tip=None,
            context_builder=ContextBuilder(Store(entries)),
        )
        assert len(projection.history_entries) == len(step["expected_records"]), step[
            "name"
        ]
        assert [record["message"] for record in projection.history_entries] == step[
            "expected_messages"
        ]
        for record, expected in zip(
            projection.history_entries, step["expected_records"], strict=True
        ):
            assert {key: record["data"].get(key) for key in expected} == expected, step[
                "name"
            ]
            assert record["source"] == fixture["source"]
            assert record["data"]["display"] == fixture["display"]
            assert record["message"]["role"] == "user"
            if expected["action"] == "published":
                assert (
                    record["data"]["full_content"] in record["message"]["content"]
                    or record["data"]["update_format"] == "diff"
                )
            record["id"] = f"context-{len(entries)}"
            entries.append(record)
        if step["name"] == "unavailable":
            # Python exposes a retained diagnostic; Go persists no new record.
            assert [(item.action, item.reason) for item in projection.projected] == [
                ("retained", "unavailable")
            ]
            assert [error.error_code for error in projection.errors] == [
                "fixture-unavailable"
            ]


def test_shared_context_states() -> None:
    check_context(load("context_states.json"))


def test_context_unavailable_mutation_is_detected() -> None:
    fixture = copy.deepcopy(load("context_states.json"))
    fixture["steps"][2]["atoms"][0]["status"] = "absent"
    with pytest.raises(AssertionError):
        check_context(fixture)
