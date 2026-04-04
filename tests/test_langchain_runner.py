"""Black-box tests for ``langchain_runner.py``.

This file treats the runner as a standalone subprocess contract:
- request file parsing
- tool discovery/invocation
- injected argument handling
- structured error/traceback serialization
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest


RUNNER_PATH = (
    Path(__file__).resolve().parents[1]
    / "host"
    / "src"
    / "blade_agent"
    / "host"
    / "execution"
    / "langchain_runner.py"
)


@pytest.fixture
def tool_dir(tmp_path: Path) -> Path:
    skill_dir = tmp_path / "demo_skill"
    skill_dir.mkdir()
    (skill_dir / "tools.py").write_text(
        """
from __future__ import annotations

from typing import Annotated

from langchain_core.tools import InjectedToolArg, tool


@tool
def add(a: int, b: int) -> int:
    \"\"\"Add two integers.\"\"\"
    return a + b


@tool
def explode() -> str:
    \"\"\"Raise an exception for testing.\"\"\"
    raise RuntimeError("boom")


@tool
def return_dict() -> dict:
    \"\"\"Return a dictionary result.\"\"\"
    return {"message": "ok", "count": 2}


@tool
def return_inf() -> dict:
    \"\"\"Return a dictionary containing infinity.\"\"\"
    return {"value": float("inf"), "nested": {"other": float("-inf")}}


@tool
def use_injection(name: str, session_dir: Annotated[str, InjectedToolArg]) -> dict:
    \"\"\"Return injected values.\"\"\"
    return {"name": name, "session_dir": session_dir}
""".strip()
        + "\n",
        encoding="utf-8",
    )
    return skill_dir


def _run_request(tmp_path: Path, request_content: str) -> subprocess.CompletedProcess[str]:
    request_path = tmp_path / "request.json"
    request_path.write_text(request_content, encoding="utf-8")
    return subprocess.run(
        [sys.executable, str(RUNNER_PATH), str(request_path)],
        capture_output=True,
        text=True,
        check=False,
    )


def _run_json_request(tmp_path: Path, request: dict) -> tuple[subprocess.CompletedProcess[str], dict]:
    request_path = tmp_path / "request.json"
    completed = _run_request(tmp_path, json.dumps(request, ensure_ascii=False))
    result_path = Path(f"{request_path}.result.json")
    return completed, json.loads(result_path.read_text(encoding="utf-8"))


def test_runner_executes_tool_successfully(tmp_path: Path, tool_dir: Path):
    completed, payload = _run_json_request(
        tmp_path,
        {
            "tool_path": str(tool_dir / "tools.py"),
            "tool_name": "add",
            "arguments": {"a": 2, "b": 3},
            "injections": {},
        },
    )

    assert completed.returncode == 0
    assert completed.stdout == ""
    assert payload == {"status": "ok", "result": "5"}


def test_runner_returns_error_when_tool_is_missing(tmp_path: Path, tool_dir: Path):
    completed, payload = _run_json_request(
        tmp_path,
        {
            "tool_path": str(tool_dir / "tools.py"),
            "tool_name": "missing",
            "arguments": {},
            "injections": {},
        },
    )

    assert completed.returncode == 1
    assert payload["status"] == "error"
    assert "not found" in payload["error"]
    assert payload["traceback"]


def test_runner_returns_error_and_traceback_when_tool_raises(tmp_path: Path, tool_dir: Path):
    completed, payload = _run_json_request(
        tmp_path,
        {
            "tool_path": str(tool_dir / "tools.py"),
            "tool_name": "explode",
            "arguments": {},
            "injections": {},
        },
    )

    assert completed.returncode == 1
    assert payload["status"] == "error"
    assert "boom" in payload["error"]
    assert "RuntimeError" in payload["traceback"]


def test_runner_preserves_dict_results(tmp_path: Path, tool_dir: Path):
    completed, payload = _run_json_request(
        tmp_path,
        {
            "tool_path": str(tool_dir / "tools.py"),
            "tool_name": "return_dict",
            "arguments": {},
            "injections": {},
        },
    )

    assert completed.returncode == 0
    assert completed.stdout == ""
    assert payload["status"] == "ok"
    assert payload["result"] == {"message": "ok", "count": 2}


def test_runner_sanitizes_infinity_to_none(tmp_path: Path, tool_dir: Path):
    completed, payload = _run_json_request(
        tmp_path,
        {
            "tool_path": str(tool_dir / "tools.py"),
            "tool_name": "return_inf",
            "arguments": {},
            "injections": {},
        },
    )

    assert completed.returncode == 0
    assert completed.stdout == ""
    assert payload["status"] == "ok"
    assert payload["result"] == {"value": None, "nested": {"other": None}}


def test_runner_injects_injected_tool_args(tmp_path: Path, tool_dir: Path):
    completed, payload = _run_json_request(
        tmp_path,
        {
            "tool_path": str(tool_dir / "tools.py"),
            "tool_name": "use_injection",
            "arguments": {"name": "demo", "session_dir": "ignored"},
            "injections": {"session_dir": "/tmp/injected"},
        },
    )

    assert completed.returncode == 0
    assert completed.stdout == ""
    assert payload["status"] == "ok"
    assert payload["result"] == {"name": "demo", "session_dir": "/tmp/injected"}


def test_runner_invalid_json_input_returns_error(tmp_path: Path):
    completed = _run_request(tmp_path, "{invalid json")
    payload = json.loads(
        Path(f"{tmp_path / 'request.json'}.result.json").read_text(encoding="utf-8")
    )

    assert completed.returncode == 1
    assert payload["status"] == "error"
    assert payload["traceback"]
