"""Shared P9 wire samples anchor Go output to the Python query/history reader."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from blade_agent.host.orchestrator.headless_setup import build_headless_end_result
from blade_agent.host.sessions.history import JsonlHistoryStore
from blade_agent.server.routes.internal_runner import RunLookup

SAMPLES = Path(__file__).resolve().parents[1] / "ba/internal/runner/testdata"


def test_previous_query_input_sample() -> None:
    sample = json.loads((SAMPLES / "protocol_previous.json").read_text())
    lookup = RunLookup.model_validate(sample["lookup"])
    assert lookup.input is not None
    assert lookup.input.model_dump() == sample["lookup"]["input"]
    assert lookup.session_id == "s1"
    assert lookup.user_id == "alice"
    assert lookup.input.thinking_override is False


def test_runner_input_cannot_supply_arbitrary_metric_source() -> None:
    with pytest.raises(ValidationError, match="Extra inputs are not permitted"):
        RunLookup.model_validate({
            "session_id": "s1", "user_id": "alice",
            "input": {"headless": True, "source": "unbounded-client-label"},
        })


@pytest.mark.parametrize(("field", "value"), [
    ("command_id", "command-1"), ("command_id", None),
    ("mode_override", "executing"), ("mode_override", None),
    ("whatif", {"question": "another branch"}), ("whatif", None),
    ("input_source", {"source_kind": "board", "event_id": "board:1", "project_id": 7, "task_id": "1"}),
    ("input_source", {
        "source_kind": "bg_bash", "event_id": "bg:1", "task_id": "one", "nonce": "n",
        "background_task": {"task_id": "one", "status": "succeeded", "exit_code": 0},
    }),
])
def test_new_query_input_fields_preserve_explicit_presence(field, value) -> None:
    sample = json.loads((SAMPLES / "protocol_previous.json").read_text())
    sample["lookup"]["input"][field] = value
    lookup = RunLookup.model_validate(sample["lookup"])
    assert lookup.input is not None
    assert lookup.input.model_dump() == sample["lookup"]["input"]
    assert json.loads(lookup.model_dump_json())["input"] == sample["lookup"]["input"]
    assert field in lookup.input.model_fields_set
    assert lookup.input.thinking_override is False


@pytest.mark.parametrize("topic", [
    {}, {"topic_asset_refs": [], "topic_asset_note": None},
    {"topic_asset_refs": [{"asset_id": "asset-1", "type": "file"}], "topic_asset_note": {"name": "source"}},
])
def test_query_input_topic_presence_is_unchanged(topic) -> None:
    sample = json.loads((SAMPLES / "protocol_previous.json").read_text())
    sample["lookup"]["input"].update(topic)
    lookup = RunLookup.model_validate(sample["lookup"])
    assert lookup.input is not None
    assert lookup.input.model_dump() == sample["lookup"]["input"]
    assert json.loads(lookup.model_dump_json())["input"] == sample["lookup"]["input"]


@pytest.mark.parametrize("version", ["previous", "current"])
def test_go_log_samples_in_python_history(version: str, tmp_path: Path) -> None:
    sample = json.loads((SAMPLES / f"protocol_{version}.json").read_text())
    history_dir = tmp_path / ".blade/history"
    history_dir.mkdir(parents=True)
    history_file = history_dir / "session.jsonl"
    history_file.write_text("".join(json.dumps(record) + "\n" for record in sample["records"]))
    store = JsonlHistoryStore(tmp_path)
    visible = store.entries()
    expected_messages = [record for record in sample["records"] if record["kind"] == "message"]
    assert [entry["message"] for entry in visible] == [entry["message"] for entry in expected_messages]
    for entry, expected in zip(visible, expected_messages, strict=True):
        assert entry["log_seq"] == expected["log_seq"]
    assert store.load() is True
    assert store.entries() == visible


def test_current_headless_outcome_matches_python() -> None:
    sample = json.loads((SAMPLES / "protocol_current.json").read_text())["records"][0]
    expected = build_headless_end_result(
        loop_result=SimpleNamespace(output="blocked", finish_reason="completed"),
        output_schema=None,
        empty_output=False,
    )
    assert sample["status"] == "failed"
    assert sample["structured_result"] == expected
