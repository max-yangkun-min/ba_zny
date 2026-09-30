"""Shared P9 wire samples anchor Go output to the Python query/history reader."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host.orchestrator.headless_setup import build_headless_end_result
from blade_agent.host.sessions.history import JsonlHistoryStore
from blade_agent.server.routes.internal_runner import RunLookup

SAMPLES = Path(__file__).resolve().parents[1] / "ba/internal/runner/testdata"


def test_previous_query_input_sample() -> None:
    sample = json.loads((SAMPLES / "protocol_previous.json").read_text())
    # Pydantic is the real server request parser. False and optional fields
    # must survive rather than being replaced by a default or dropped.
    lookup = RunLookup.model_validate(sample["lookup"])
    assert lookup.input is not None
    assert lookup.input.model_dump() == sample["lookup"]["input"]
    assert lookup.session_id == "s1"
    assert lookup.user_id == "alice"
    assert lookup.input.thinking_override is False


@pytest.mark.parametrize("version", ["previous", "current"])
def test_go_log_samples_in_python_history(version: str, tmp_path: Path) -> None:
    sample = json.loads((SAMPLES / f"protocol_{version}.json").read_text())
    history_dir = tmp_path / ".blade/history"
    history_dir.mkdir(parents=True)
    history_file = history_dir / "session.jsonl"
    history_file.write_text("".join(json.dumps(record) + "\n" for record in sample["records"]))
    store = JsonlHistoryStore(tmp_path)
    # Controls are intentionally hidden from the conversation projection.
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
