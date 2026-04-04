from __future__ import annotations

import asyncio
from pathlib import Path
import sys

import pytest

from blade_agent.host.execution import LocalExecutionRuntime, SandboxManager, SessionExecutionRuntime


@pytest.mark.asyncio
async def test_local_execution_runtime_runs_commands_and_file_ops(tmp_path: Path) -> None:
    runtime = LocalExecutionRuntime(SandboxManager(tmp_path))

    result = await runtime.run_command("printf hello")
    write = await runtime.write_file("notes.txt", "alpha\nbeta\n")
    read = await runtime.read_file("notes.txt", offset=1, limit=1)
    edited = await runtime.edit_file("notes.txt", "beta", "gamma")
    matches = await runtime.grep("gamma")

    assert result.output == "hello"
    assert Path(write.path).read_text(encoding="utf-8") == "alpha\ngamma\n"
    assert read.content == "beta\n"
    assert edited.path.endswith("notes.txt")
    assert matches[0].line == "gamma"


@pytest.mark.asyncio
async def test_local_execution_runtime_runs_skill_tool(tmp_path: Path) -> None:
    runtime = LocalExecutionRuntime(SandboxManager(tmp_path))
    skill_dir = tmp_path / "demo_skill"
    skill_dir.mkdir()
    (skill_dir / "tools.py").write_text(
        """
from langchain_core.tools import tool


@tool
def add(a: int, b: int) -> int:
    \"\"\"Add two integers.\"\"\"
    return a + b
""".strip()
        + "\n",
        encoding="utf-8",
    )

    result = await runtime.run_skill_tool(skill_dir, "add", {"a": 2, "b": 3})

    assert result.is_error is False
    assert result.output == "5"


@pytest.mark.asyncio
async def test_local_execution_runtime_rejects_background_cwd_outside_workspace(
    tmp_path: Path,
) -> None:
    runtime = LocalExecutionRuntime(SandboxManager(tmp_path))

    with pytest.raises(ValueError, match="workspace_root"):
        await runtime.run_background("echo nope", cwd="../outside")


@pytest.mark.asyncio
async def test_session_execution_runtime_isolates_workspace_per_session(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    session_a = workspace / "session-a"
    session_b = workspace / "session-b"
    session_a.mkdir(parents=True)
    session_b.mkdir(parents=True)

    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda session_id: workspace / session_id,
    )

    await runtime.write_file(str(session_a / "notes.txt"), "alpha")
    await runtime.write_file(str(session_b / "notes.txt"), "beta")

    assert (session_a / "notes.txt").read_text(encoding="utf-8") == "alpha"
    assert (session_b / "notes.txt").read_text(encoding="utf-8") == "beta"
    assert runtime.runtime_for_session("session-a").workspace_root == session_a.resolve()
    assert runtime.runtime_for_session("session-b").workspace_root == session_b.resolve()
    assert runtime.background_manager_for_session("session-a") is not runtime.background_manager_for_session("session-b")


@pytest.mark.asyncio
async def test_session_execution_runtime_drop_session_stops_background_tasks(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    session_dir = workspace / "session-a"
    session_dir.mkdir(parents=True)
    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda session_id: workspace / session_id,
    )
    manager = runtime.background_manager_for_session("session-a")

    task_id = await runtime.run_background(
        f'"{sys.executable}" -c "import time; time.sleep(10)"',
        cwd=str(session_dir),
    )
    await asyncio.sleep(0.2)

    assert manager is not None
    assert manager.get_status(task_id)["status"] == "running"

    runtime.drop_session("session-a")
    await asyncio.sleep(0)

    assert manager.get_status(task_id)["status"] == "done"
    assert manager.has_running() is False
    assert runtime.background_manager_for_session("session-a") is not manager


def test_session_execution_runtime_rejects_workspace_root_path_without_session_id(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda session_id: workspace / session_id,
    )

    with pytest.raises(ValueError, match="session directory under workspace_root"):
        runtime._session_id_from_path(str(workspace))
