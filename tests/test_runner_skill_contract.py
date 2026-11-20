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


@pytest.mark.parametrize("case", _CASES, ids=lambda case: case["name"])
def test_python_skill_validator_matches_runner_fixture(case: dict[str, str]) -> None:
    feedback, error = validate_skill_md(case["content"])
    expected_error = case.get("error", "")
    # The runner now accepts the legacy fixtures whose only error was in the body.
    if "frontmatter" not in expected_error:
        assert error is None
        if "feedback" in case:
            assert feedback == case["feedback"].partition("\n- 已识别必选章节")[0]
        else:
            assert feedback is not None and feedback.startswith("解析结果: 技能名称 ")
    else:
        assert feedback is None
        if expected_error == _YAML_ERROR_PREFIX:
            assert error is not None and error.startswith(expected_error)
        else:
            assert error == expected_error
