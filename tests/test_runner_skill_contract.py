"""Freeze the Python SKILL.md contract shared with the Go runner tests."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from blade_agent.host.tool_host._plan_skill_validators import validate_skill_md


_FIXTURE_PATH = (
    Path(__file__).resolve().parents[1]
    / "ba/internal/runner/tools/testdata/skill_md_contract.json"
)
_CASES = json.loads(_FIXTURE_PATH.read_text(encoding="utf-8"))
_YAML_ERROR_PREFIX = "SKILL.md 的 YAML frontmatter 不合法："


def test_skill_contract_fixture_shape() -> None:
    assert _CASES
    names = [case["name"] for case in _CASES]
    assert len(names) == len(set(names))
    for case in _CASES:
        assert set(case) in (
            {"name", "content", "feedback"},
            {"name", "content", "error"},
        )
        assert all(isinstance(value, str) for value in case.values())


@pytest.mark.parametrize("case", _CASES, ids=lambda case: case["name"])
def test_python_skill_validator_matches_runner_fixture(case: dict[str, str]) -> None:
    feedback, error = validate_skill_md(case["content"])
    if "feedback" in case:
        assert error is None
        assert feedback == case["feedback"]
    else:
        assert feedback is None
        expected_error = case["error"]
        if expected_error == _YAML_ERROR_PREFIX:
            # Parser diagnostics vary by YAML implementation and version.
            assert error is not None
            assert error.startswith(expected_error)
        else:
            assert error == expected_error
