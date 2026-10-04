"""Small shared inputs, with model Context and UI expectations kept separate."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.events import Event
from blade_agent.host.projections import ProjectionBuilder
from blade_agent.host.projections.types import PatchEnvelope, TurnProjection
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


def ui_view(turn: Any) -> dict[str, Any]:
    view = {
        "turn_id": turn.turn_id,
        "loop_id": turn.loop_id,
        "status": turn.status,
        "role": turn.role,
        "kind": turn.kind,
        "blocks": [
            {"type": block.type, "content": block.content} for block in turn.blocks
        ],
    }
    if turn.kind == "context":
        view.update(
            {
                key: getattr(turn, key)
                for key in [
                    "context_name",
                    "context_order",
                    "context_action",
                    "context_revision",
                    "context_content",
                    "display_title",
                ]
            }
        )
    return view


def check_events(fixture: dict[str, Any]) -> None:
    builder = ProjectionBuilder(delta_flush_interval=0)
    latest = {}
    for event in fixture["events"]:
        result = builder.on_event(Event.model_validate(event))
        for turn in result if isinstance(result, list) else [result]:
            if isinstance(turn, PatchEnvelope):
                turn = TurnProjection.model_validate(turn.data["turn"])
            if isinstance(turn, TurnProjection):
                latest[turn.turn_id] = ui_view(turn)
    assert list(latest.values()) == fixture["expected_ui"]
    history = ProjectionBuilder().from_history(Store(fixture["records"]))
    assert [ui_view(turn) for turn in history] == fixture["expected_ui"]


def test_shared_context_states() -> None:
    check_context(load("context_states.json"))


def test_shared_event_terminal_child() -> None:
    check_events(load("event_terminal_child.json"))


def test_context_unavailable_mutation_is_detected() -> None:
    fixture = copy.deepcopy(load("context_states.json"))
    fixture["steps"][2]["atoms"][0]["status"] = "absent"
    with pytest.raises(AssertionError):
        check_context(fixture)


@pytest.mark.parametrize(
    "mutation",
    ["missing-loop", "delta-order", "terminal-reopen"],
    ids=["missing-loop", "delta-order", "terminal-reopen"],
)
def test_event_mutations_are_detected(mutation: str) -> None:
    fixture = copy.deepcopy(load("event_terminal_child.json"))
    if mutation == "missing-loop":
        fixture["records"][2].pop("loop_name")
    elif mutation == "terminal-reopen":
        fixture["events"][-1]["type"] = "loop:turn"
        fixture["events"][-1]["payload"]["turn_id"] = "phantom-turn"
    else:
        fixture["events"][2], fixture["events"][3] = (
            fixture["events"][3],
            fixture["events"][2],
        )
        # Without a complete response payload, the ordered deltas are the oracle.
        for event in fixture["events"]:
            if (
                event["type"] == "llm:response:done"
                and event["payload"]["loop_name"] == "root"
            ):
                event["payload"].pop("content")
    with pytest.raises(AssertionError):
        check_events(fixture)
