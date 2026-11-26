from __future__ import annotations

import json
import subprocess
import sys
import time
from pathlib import Path

import pytest


REPO_ROOT = Path(__file__).parents[1]
CLI = REPO_ROOT / "builtin" / "clis" / "langchain2cli" / "langchain2cli.py"


def _write_tools(tmp_path: Path, source: str) -> Path:
    path = tmp_path / "tools.py"
    path.write_text(source, encoding="utf-8")
    return path


def _run_cli(
    tools_file: Path,
    *args: str,
    stdin: str | None = None,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(CLI), str(tools_file), *args],
        input=stdin,
        capture_output=True,
        text=True,
        check=False,
        timeout=10,
    )


def test_lists_tools_export_and_invokes_sync_tool(tmp_path: Path) -> None:
    tools_file = _write_tools(
        tmp_path,
        '''
from langchain_core.tools import tool

@tool
def add_numbers(a: float, b: float) -> float:
    """Add two numbers."""
    return a + b

TOOLS = [add_numbers]
''',
    )

    listed = _run_cli(tools_file, "--list")
    called = _run_cli(tools_file, "add_numbers", "--args", '{"a":2.5,"b":3.5}')

    assert listed.returncode == 0, listed.stderr
    definition = json.loads(listed.stdout)["tools"][0]
    assert definition["name"] == "add_numbers"
    assert definition["description"] == "Add two numbers."
    assert definition["input_schema"]["required"] == ["a", "b"]
    assert called.returncode == 0, called.stderr
    assert json.loads(called.stdout) == {"result": 6.0}


def test_uses_all_and_supports_async_file_and_stdin_arguments(tmp_path: Path) -> None:
    tools_file = _write_tools(
        tmp_path,
        '''
from langchain_core.tools import tool

@tool
async def greet(name: str) -> str:
    """Greet someone."""
    return f"你好，{name}"

@tool
def hidden() -> str:
    """Not exported."""
    return "hidden"

__all__ = ["greet"]
''',
    )
    args_file = tmp_path / "args.json"
    args_file.write_text('{"name":"小明"}', encoding="utf-8")

    listed = _run_cli(tools_file, "--list")
    from_file = _run_cli(tools_file, "greet", "--args-file", str(args_file))
    from_stdin = _run_cli(
        tools_file, "greet", "--args-file", "-", stdin='{"name":"小红"}'
    )

    assert [item["name"] for item in json.loads(listed.stdout)["tools"]] == ["greet"]
    assert json.loads(from_file.stdout) == {"result": "你好，小明"}
    assert json.loads(from_stdin.stdout) == {"result": "你好，小红"}


def test_scans_tools_preserves_schema_and_lazy_imports(tmp_path: Path) -> None:
    (tmp_path / "helper.py").write_text(
        'def message() -> str:\n    return "hello"\n', encoding="utf-8"
    )
    tools_file = _write_tools(
        tmp_path,
        '''
from langchain_core.tools import tool

SCHEMA = {
    "type": "object",
    "properties": {},
    "additionalProperties": False,
}

@tool(args_schema=SCHEMA)
def inspect() -> dict:
    """Inspect a lazy sibling import."""
    from helper import message
    return {"message": message(), "value": float("nan")}
''',
    )

    listed = _run_cli(tools_file, "--list")
    called = _run_cli(tools_file, "inspect")
    unexpected = _run_cli(tools_file, "inspect", "--args", '{"unknown":true}')

    schema = json.loads(listed.stdout)["tools"][0]["input_schema"]
    assert schema["type"] == "object"
    assert schema["properties"] == {}
    assert schema["additionalProperties"] is False
    assert json.loads(called.stdout) == {
        "result": {"message": "hello", "value": None}
    }
    assert json.loads(unexpected.stderr)["error"]["code"] == "TOOL_ERROR"


def test_quarantines_python_native_and_child_process_output(tmp_path: Path) -> None:
    tools_file = _write_tools(
        tmp_path,
        '''
import os
import subprocess
import sys
from langchain_core.tools import tool

print("loading")

@tool
def noisy() -> str:
    """Write through Python, a native fd, and a child process."""
    print("python output")
    os.write(1, b"native output\\n")
    subprocess.run([sys.executable, "-c", "print('child output')"], check=True)
    return "done"
''',
    )

    called = _run_cli(tools_file, "noisy")

    assert called.returncode == 0, called.stderr
    assert json.loads(called.stdout) == {"result": "done"}
    assert "loading\n" in called.stderr
    assert "python output\n" in called.stderr
    assert "native output\n" in called.stderr
    assert "child output\n" in called.stderr


@pytest.mark.process
def test_does_not_wait_for_long_lived_child_process(tmp_path: Path) -> None:
    tools_file = _write_tools(
        tmp_path,
        '''
import subprocess
import sys
from langchain_core.tools import tool

@tool
def start_child() -> str:
    """Start a child that outlives this invocation."""
    subprocess.Popen([sys.executable, "-c", "import time; time.sleep(3)"])
    return "done"
''',
    )

    started_at = time.monotonic()
    called = _run_cli(tools_file, "start_child")
    elapsed = time.monotonic() - started_at

    assert called.returncode == 0, called.stderr
    assert json.loads(called.stdout) == {"result": "done"}
    assert elapsed < 2


def test_does_not_wait_for_tool_owned_thread_or_async_task(tmp_path: Path) -> None:
    thread_tools = _write_tools(
        tmp_path,
        '''
import threading
from langchain_core.tools import tool

@tool
def start_thread() -> str:
    """Start a non-daemon thread."""
    threading.Thread(target=threading.Event().wait).start()
    return "thread done"
''',
    )
    thread_result = _run_cli(thread_tools, "start_thread")

    task_dir = tmp_path / "task"
    task_dir.mkdir()
    task_tools = _write_tools(
        task_dir,
        '''
import asyncio
from langchain_core.tools import tool

async def ignore_cancellation() -> None:
    while True:
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            continue

@tool
async def start_task() -> str:
    """Start an async task that refuses cancellation."""
    asyncio.create_task(ignore_cancellation())
    return "task done"
''',
    )
    task_result = _run_cli(task_tools, "start_task")

    assert json.loads(thread_result.stdout) == {"result": "thread done"}
    assert json.loads(task_result.stdout) == {"result": "task done"}


def test_serializes_result_inside_output_quarantine(tmp_path: Path) -> None:
    tools_file = _write_tools(
        tmp_path,
        '''
import os
from langchain_core.tools import tool

class NoisyResult:
    def model_dump(self) -> dict:
        os.write(1, b"serializing\\n")
        return {"value": "done"}

@tool
def result() -> object:
    """Return an object that writes while being serialized."""
    return NoisyResult()
''',
    )

    called = _run_cli(tools_file, "result")

    assert json.loads(called.stdout) == {"result": {"value": "done"}}
    assert called.stderr == "serializing\n"


def test_reports_base_exceptions_and_serialization_failures(tmp_path: Path) -> None:
    tools_file = _write_tools(
        tmp_path,
        '''
import asyncio
from langchain_core.tools import tool

class BrokenResult:
    def model_dump(self) -> dict:
        raise RuntimeError("broken serializer")

@tool
async def cancelled() -> str:
    """Propagate cancellation."""
    raise asyncio.CancelledError

@tool
def exits() -> str:
    """Exit through a library parser."""
    raise SystemExit(7)

@tool
def broken_result() -> object:
    """Return an object whose serializer fails."""
    return BrokenResult()
''',
    )

    cancelled = _run_cli(tools_file, "cancelled")
    exited = _run_cli(tools_file, "exits")
    broken = _run_cli(tools_file, "broken_result")

    assert json.loads(cancelled.stderr)["error"]["code"] == "TOOL_ERROR"
    assert json.loads(exited.stderr)["error"] == {
        "code": "TOOL_ERROR",
        "message": "Tool 'exits' failed: 7",
    }
    assert json.loads(broken.stderr)["error"] == {
        "code": "SERIALIZATION_ERROR",
        "message": "Failed to serialize tool result: broken serializer",
    }
    assert cancelled.stdout == exited.stdout == broken.stdout == ""


def test_reports_injected_arguments_as_unsupported(tmp_path: Path) -> None:
    tools_file = _write_tools(
        tmp_path,
        '''
from typing import Annotated
from langchain_core.tools import InjectedToolArg, tool

@tool
def reveal(value: str, secret: Annotated[str, InjectedToolArg]) -> str:
    """Join a value with an injected secret."""
    return value + secret
''',
    )

    listed = _run_cli(tools_file, "--list")
    called = _run_cli(tools_file, "reveal", "--args", '{"value":"x"}')

    definition = json.loads(listed.stdout)["tools"][0]
    assert definition["unsupported"] == {
        "code": "UNSUPPORTED_INJECTED_ARG",
        "fields": ["secret"],
    }
    assert json.loads(called.stderr)["error"]["code"] == "UNSUPPORTED_INJECTED_ARG"


def test_reports_structured_input_import_and_validation_errors(tmp_path: Path) -> None:
    tools_file = _write_tools(
        tmp_path,
        '''
from langchain_core.tools import tool

@tool
def echo(value: str) -> str:
    """Echo a value."""
    return value
''',
    )
    invalid_json = _run_cli(tools_file, "echo", "--args", "not-json")
    invalid_arguments = _run_cli(tools_file, "echo", "--args", "{}")
    missing_tool = _run_cli(tools_file, "missing")
    broken_file = _write_tools(tmp_path, "raise RuntimeError('broken import')\n")
    broken_import = _run_cli(broken_file, "--list")

    assert json.loads(invalid_json.stderr)["error"]["code"] == "INVALID_JSON"
    assert json.loads(invalid_arguments.stderr)["error"]["code"] == "VALIDATION_ERROR"
    assert json.loads(missing_tool.stderr)["error"]["code"] == "TOOL_NOT_FOUND"
    assert json.loads(broken_import.stderr)["error"]["code"] == "IMPORT_ERROR"


def test_standalone_cli_and_runner_work_without_site_packages(tmp_path: Path) -> None:
    from shutil import copyfile

    # Ship each entry point on its own, with no import help from the checkout.
    runner_source = (
        REPO_ROOT / "host/src/blade_agent/host/execution/langchain_runner.py"
    )
    cli = tmp_path / "langchain2cli"
    runner = tmp_path / "langchain_runner.py"
    copyfile(CLI, cli)
    copyfile(runner_source, runner)
    tools_file = _write_tools(
        tmp_path,
        '''
from __future__ import annotations
from importlib.util import find_spec
from typing import Annotated

assert find_spec("pydantic") is None
assert find_spec("blade_agent") is None

from langchain.tools import BaseTool, InjectedToolArg, tool
from langchain_core.tools import BaseTool as CoreBaseTool

assert BaseTool is CoreBaseTool

@tool("join", parse_docstring=True)
async def join(values: list[int], session_dir: Annotated[str, InjectedToolArg()]) -> dict:
    """Join integer values.

    Args:
        values: The values to join.
    """
    return {"total": sum(values), "workspace": session_dir}

class Greeting(BaseTool):
    name = "greeting"
    description = "Greet a person."

    async def _arun(self, name: str = "world") -> str:
        return f"hello {name}"

greeting = Greeting()
TOOLS = [join, greeting]
''',
    )

    def run(script: Path, *arguments: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, "-I", "-S", str(script), *arguments],
            cwd=tmp_path,
            capture_output=True,
            text=True,
            timeout=10,
        )

    listed = run(cli, str(tools_file), "--list")
    assert listed.returncode == 0, listed.stderr
    join_schema, greeting_schema = json.loads(listed.stdout)["tools"]
    assert join_schema["input_schema"] == {
        "type": "object",
        "properties": {
            "values": {
                "type": "array",
                "items": {"type": "integer"},
                "description": "The values to join.",
            },
        },
        "required": ["values"],
    }
    assert join_schema["unsupported"]["fields"] == ["session_dir"]
    assert greeting_schema["input_schema"]["properties"]["name"]["default"] == "world"
    called = run(cli, str(tools_file), "greeting")
    assert json.loads(called.stdout) == {"result": "hello world"}
    invalid = run(cli, str(tools_file), "greeting", "--args", '{"name":42}')
    assert json.loads(invalid.stderr)["error"]["code"] == "VALIDATION_ERROR"

    request = tmp_path / "request.json"
    request.write_text(json.dumps({
        "tool_path": str(tools_file),
        "tool_name": "join",
        "arguments": {"values": [2, 3], "session_dir": "caller"},
        "injections": {"session_dir": "runtime"},
    }), encoding="utf-8")
    called = run(runner, str(request))
    payload = json.loads(request.with_suffix(".json.result.json").read_text(encoding="utf-8"))
    assert called.returncode == 0, payload
    assert payload == {"status": "ok", "result": {"total": 5, "workspace": "runtime"}}


@pytest.mark.parametrize(
    ("source", "code"),
    [("TOOLS = [object()]", "INVALID_EXPORT"), ("TOOLS = []", "NO_TOOLS")],
)
def test_reports_invalid_or_empty_exports(tmp_path: Path, source: str, code: str) -> None:
    result = _run_cli(_write_tools(tmp_path, source), "--list")
    assert json.loads(result.stderr)["error"]["code"] == code


def test_embedded_compatibility_matches_the_runner() -> None:
    from scripts.sync_skill_tool_compat import RUNNER, sync_cli

    source = CLI.read_text(encoding="utf-8")
    assert sync_cli(source, RUNNER.read_text(encoding="utf-8")) == source
