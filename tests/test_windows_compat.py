"""Tests for Windows compatibility-related helpers."""

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.sandbox import LocalSandboxProvider, Sandbox
from blade_agent.host.skills import ToolLoader


def test_resolve_path_unix_absolute_outside_root_raises(tmp_path: Path):
    sandbox = Sandbox(LocalSandboxProvider(tmp_path / "sandbox"))
    with pytest.raises(ValueError, match="不在沙盒根目录"):
        sandbox.resolve_path("/etc/foo")


def test_resolve_path_relative(tmp_path: Path):
    sandbox = Sandbox(LocalSandboxProvider(tmp_path / "sandbox"))
    resolved = sandbox.resolve_path("folder/data.txt")
    assert resolved == sandbox.root / "folder" / "data.txt"


def test_resolve_path_inside_sandbox(tmp_path: Path):
    sandbox = Sandbox(LocalSandboxProvider(tmp_path / "sandbox"))
    absolute_inside = sandbox.root / "subdir" / "inside.txt"
    resolved = sandbox.resolve_path(str(absolute_inside))
    assert resolved == absolute_inside


def test_resolve_path_normpath(tmp_path: Path):
    sandbox = Sandbox(LocalSandboxProvider(tmp_path / "sandbox"))
    resolved = sandbox.resolve_path("dir/sub/../file.txt")
    assert resolved == sandbox.root / "dir" / "file.txt"


@pytest.mark.asyncio
async def test_execute_tool_with_injection_str_conversion(tmp_path: Path):
    loader = ToolLoader([])

    try:
        from langchain_core.tools import InjectedToolArg
    except Exception:
        pytest.skip("langchain_core.tools.InjectedToolArg is required for this test")

    class _InjectedField:
        metadata = (InjectedToolArg,)

    tool = SimpleNamespace(
        name="demo",
        description="demo",
        args_schema=SimpleNamespace(model_fields={"session_dir": _InjectedField()}),
        ainvoke=AsyncMock(return_value="ok"),
    )
    loader._lc_registry["demo"] = tool

    session_dir = tmp_path / "session"
    result = await loader.execute_tool_with_injection(
        "demo", arguments={}, session_dir=session_dir
    )

    assert result == "ok"
    tool.ainvoke.assert_awaited_once()
    called_args = tool.ainvoke.await_args.args[0]
    assert called_args["session_dir"] == str(session_dir)
