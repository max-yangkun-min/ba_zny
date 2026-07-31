"""Black-box tests for ``langchain_runner.py``.

This file treats the runner as a standalone subprocess contract:
- request file parsing
- tool discovery/invocation
- injected argument handling
- structured error/traceback serialization
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest


SOURCE_ROOT = Path(
    os.environ.get("BLADE_TEST_SOURCE_ROOT", Path(__file__).resolve().parents[1])
)
RUNNER_PATH = (
    SOURCE_ROOT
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


def test_runner_reports_stderr_when_result_file_write_fails(tmp_path: Path, tool_dir: Path):
    locked_dir = tmp_path / "locked"
    locked_dir.mkdir()
    request_path = locked_dir / "request.json"
    request_path.write_text(
        json.dumps(
            {
                "tool_path": str(tool_dir / "tools.py"),
                "tool_name": "explode",
                "arguments": {},
                "injections": {},
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    os.chmod(locked_dir, 0o500)

    try:
        completed = subprocess.run(
            [sys.executable, str(RUNNER_PATH), str(request_path)],
            capture_output=True,
            text=True,
            check=False,
        )
    finally:
        os.chmod(locked_dir, 0o700)

    assert completed.returncode == 1
    assert "boom" in completed.stderr
    assert "failed to write result file" in completed.stderr
    assert "secondary write failure traceback" in completed.stderr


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


def test_runner_describe_action_returns_tool_schemas(tmp_path: Path, tool_dir: Path):
    """describe action returns tool definitions without invoking any tool."""
    completed, payload = _run_json_request(
        tmp_path,
        {
            "action": "describe",
            "tool_path": str(tool_dir / "tools.py"),
            "tool_name": "",
            "arguments": {},
            "injections": {},
        },
    )

    assert completed.returncode == 0
    assert payload["status"] == "ok"
    tools = payload["tools"]
    names = {t["name"] for t in tools}
    assert "add" in names
    assert "explode" in names
    assert "use_injection" in names

    # Each tool must have name, description, and args_schema
    for tool_def in tools:
        assert "name" in tool_def
        assert "description" in tool_def
        assert "args_schema" in tool_def
        assert isinstance(tool_def["args_schema"], dict)


def test_runner_uses_tool_path_from_request_json(tmp_path: Path, tool_dir: Path):
    """Runner resolves tool_path from request JSON — it can be any valid path.

    This validates the protocol boundary: the runner never hardcodes paths,
    it uses whatever tool_path the request specifies.
    In Docker mode, this would be a container-visible path like
    /opt/blade/skills/<name>/tools.py; in local mode, a host path.
    """
    # Symlink the tools.py to a different location to simulate container path remapping
    alt_dir = tmp_path / "remapped" / "skill"
    alt_dir.mkdir(parents=True)
    alt_tools = alt_dir / "tools.py"
    alt_tools.write_text(
        (tool_dir / "tools.py").read_text(encoding="utf-8"),
        encoding="utf-8",
    )

    completed, payload = _run_json_request(
        tmp_path,
        {
            "tool_path": str(alt_tools),
            "tool_name": "add",
            "arguments": {"a": 100, "b": 200},
            "injections": {},
        },
    )

    assert completed.returncode == 0
    assert payload["status"] == "ok"
    assert payload["result"] == "300"


def test_runner_tool_path_must_be_tools_py(tmp_path: Path):
    """Runner rejects tool_path that doesn't point to tools.py."""
    bad_file = tmp_path / "not_tools.py"
    bad_file.write_text("pass\n", encoding="utf-8")

    completed, payload = _run_json_request(
        tmp_path,
        {
            "tool_path": str(bad_file),
            "tool_name": "add",
            "arguments": {},
            "injections": {},
        },
    )

    assert completed.returncode == 1
    assert payload["status"] == "error"
    assert "tools.py" in payload["error"]


def test_runner_nonexistent_tool_path_returns_error(tmp_path: Path):
    """Runner returns error when tool_path doesn't exist (e.g. container path on host)."""
    completed, payload = _run_json_request(
        tmp_path,
        {
            "tool_path": "/opt/blade/skills/nonexistent/tools.py",
            "tool_name": "add",
            "arguments": {},
            "injections": {},
        },
    )

    assert completed.returncode == 1
    assert payload["status"] == "error"
    assert "not found" in payload["error"].lower() or "Tool file not found" in payload["error"]


def test_runner_invalid_json_input_returns_error(tmp_path: Path):
    completed = _run_request(tmp_path, "{invalid json")
    payload = json.loads(
        Path(f"{tmp_path / 'request.json'}.result.json").read_text(encoding="utf-8")
    )

    assert completed.returncode == 1
    assert payload["status"] == "error"
    assert payload["traceback"]
