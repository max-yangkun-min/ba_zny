from __future__ import annotations

import asyncio
import os
import shlex
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from blade_agent.host.sandbox import LocalSandboxProvider, Sandbox

pytestmark = pytest.mark.process


def _python_command(code: str) -> str:
    if os.name == "nt":
        return subprocess.list2cmdline([sys.executable, "-c", code])
    return shlex.join([sys.executable, "-c", code])


def _sandbox(tmp_path: Path) -> Sandbox:
    workspace = tmp_path / "workspace"
    bg_tasks_dir = tmp_path / "session" / ".agent" / "bg_tasks"
    workspace.mkdir(parents=True, exist_ok=True)
    bg_tasks_dir.mkdir(parents=True, exist_ok=True)
    return Sandbox(LocalSandboxProvider(workspace, bg_logs_dir=bg_tasks_dir))


async def _wait_for_status(
    sandbox: Sandbox,
    bg_id: str,
    predicate,
    *,
    timeout: float = 10.0,
) -> dict[str, Any]:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        status = await sandbox.read_background_status(bg_id)
        if status is not None and predicate(status):
            return status
        await asyncio.sleep(0.05)
    raise AssertionError(f"timed out waiting for background status: {bg_id}")


async def _wait_for_log_contains(
    sandbox: Sandbox,
    bg_id: str,
    text: str,
    *,
    timeout: float = 10.0,
) -> str:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        output = await sandbox.read_background_log(bg_id)
        if text in output:
            return output
        await asyncio.sleep(0.05)
    raise AssertionError(f"timed out waiting for background log: {bg_id}")


def _pid_exists(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


@pytest.mark.asyncio
async def test_local_execute_accepts_container_workspace_absolute_cwd(tmp_path: Path) -> None:
    sandbox = _sandbox(tmp_path)
    subdir = tmp_path / "workspace" / ".root" / "智能助手工作空间" / "test-session" / "sub"
    subdir.mkdir(parents=True)

    result = await sandbox.execute(
        _python_command("import pathlib; print(pathlib.Path.cwd().name)"),
        cwd="/root/智能助手工作空间/test-session/sub",
    )

    assert result.exit_code == 0
    assert result.output.strip() == "sub"


@pytest.mark.asyncio
async def test_local_background_start_status_log_and_exit(tmp_path: Path) -> None:
    sandbox = _sandbox(tmp_path)
    command = _python_command(
        "import sys, time; "
        "print('line-1', flush=True); "
        "time.sleep(0.3); "
        "print('line-2', flush=True)"
    )

    await sandbox.start_background("bg-local", command, cwd=".")

    running = await _wait_for_status(
        sandbox,
        "bg-local",
        lambda item: item["status"] == "running" and item["pid"] is not None,
    )
    assert set(running) == {
        "run_nonce",
        "status",
        "legacy_status",
        "started_at",
        "ended_at",
        "finished_at",
        "pid",
        "pgid",
        "exit_code",
        "log_path",
        "extra",
    }
    assert running["ended_at"] is None
    assert running["finished_at"] is None
    assert running["exit_code"] is None
    assert running["run_nonce"]
    assert running["status"] == "running"
    assert running["legacy_status"] == "running"
    assert running["pid"] > 0
    assert Path(running["log_path"]).is_absolute()
    assert Path(running["log_path"]).name == "combined.log"
    assert running["extra"] is None

    completed = await _wait_for_status(
        sandbox,
        "bg-local",
        lambda item: item["status"] == "succeeded",
    )
    assert completed["legacy_status"] == "done"
    assert completed["exit_code"] == 0
    assert completed["ended_at"] is not None
    assert completed["ended_at"] >= completed["started_at"]
    assert completed["run_nonce"] == running["run_nonce"]
    assert completed["pid"] == running["pid"]
    assert completed["log_path"] == running["log_path"]

    output = await sandbox.read_background_log("bg-local")
    assert "line-1" in output
    assert "line-2" in output
    assert await sandbox.read_background_log("bg-local", tail=1) == "line-2"


@pytest.mark.asyncio
async def test_local_background_stop_terminates_process(tmp_path: Path) -> None:
    sandbox = _sandbox(tmp_path)
    command = _python_command(
        "import time; print('ready', flush=True); time.sleep(30)"
    )

    await sandbox.start_background("bg-stop", command, cwd=".")
    running = await _wait_for_status(
        sandbox,
        "bg-stop",
        lambda item: item["status"] == "running" and item["pid"] is not None,
    )
    pid = running["pid"]
    assert _pid_exists(pid)
    await _wait_for_log_contains(sandbox, "bg-stop", "ready")

    await sandbox.stop_background("bg-stop")

    completed = await _wait_for_status(
        sandbox,
        "bg-stop",
        lambda item: item["status"] in {"succeeded", "failed", "cancelled"}
        and item["exit_code"] is not None,
    )
    assert completed["pid"] == pid
    assert not _pid_exists(pid)
    assert "ready" in await sandbox.read_background_log("bg-stop")


@pytest.mark.asyncio
async def test_local_background_rejects_path_like_bg_id(tmp_path: Path) -> None:
    sandbox = _sandbox(tmp_path)

    with pytest.raises(ValueError, match="invalid background task id"):
        await sandbox.start_background("../escape", _python_command("print('nope')"), cwd=".")
