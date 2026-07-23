"""Tests for Windows compatibility-related helpers."""

import asyncio
import io
import sys
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.sandbox import LocalSandboxProvider, Sandbox
from blade_agent.host.sandbox import local as sandbox_local
from blade_agent.host.skills import ToolLoader


def test_windows_creation_flags_include_suspended_process() -> None:
    assert sandbox_local._WINDOWS_PROCESS_CREATION_FLAGS == (
        0x08000000 | 0x00000200 | 0x00000004
    )


def test_create_windows_job_retains_process_tree_handle(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[object, ...]] = []
    job = object()
    process_handle = object()
    win32api = SimpleNamespace(
        OpenProcess=lambda access, inherit, pid: (
            calls.append(("open", access, inherit, pid)) or process_handle
        ),
        CloseHandle=lambda handle: calls.append(("close", handle)),
    )
    win32con = SimpleNamespace(PROCESS_SET_QUOTA=1, PROCESS_TERMINATE=2)
    win32job = SimpleNamespace(
        CreateJobObject=lambda security, name: (
            calls.append(("create", security, name)) or job
        ),
        AssignProcessToJobObject=lambda target_job, handle: calls.append(
            ("assign", target_job, handle)
        ),
    )
    monkeypatch.setattr(sandbox_local.sys, "platform", "win32")
    monkeypatch.setitem(sys.modules, "win32api", win32api)
    monkeypatch.setitem(sys.modules, "win32con", win32con)
    monkeypatch.setitem(sys.modules, "win32job", win32job)

    assert sandbox_local._create_windows_job(42) is job
    assert ("assign", job, process_handle) in calls
    assert ("close", process_handle) in calls


@pytest.mark.asyncio
async def test_windows_termination_uses_job_after_leader_exit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    job = object()
    terminated: list[object] = []
    monkeypatch.setattr(sandbox_local.sys, "platform", "win32")
    monkeypatch.setattr(
        sandbox_local,
        "_terminate_windows_job",
        lambda target: terminated.append(target) or True,
    )
    monkeypatch.setattr(
        sandbox_local.subprocess,
        "run",
        lambda *_args, **_kwargs: pytest.fail("taskkill fallback must not run"),
    )
    process = SimpleNamespace(pid=42, returncode=0)

    await sandbox_local._terminate_async_process_tree(process, job)

    assert terminated == [job]


@pytest.mark.asyncio
async def test_windows_job_acquisition_finishes_cleanup_when_cancelled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    started = threading.Event()
    release = threading.Event()
    job = object()
    terminated: list[object] = []
    closed: list[object] = []

    def create_job(_pid: int) -> object:
        started.set()
        release.wait(timeout=1)
        return job

    monkeypatch.setattr(sandbox_local.sys, "platform", "win32")
    monkeypatch.setattr(sandbox_local, "_create_windows_job", create_job)
    monkeypatch.setattr(
        sandbox_local,
        "_terminate_windows_job",
        lambda target: terminated.append(target) or True,
    )
    monkeypatch.setattr(
        sandbox_local,
        "_close_windows_job",
        lambda target: closed.append(target),
    )
    process = SimpleNamespace(pid=42, returncode=None)

    task = asyncio.create_task(
        sandbox_local._retain_windows_job_cancellation_safe(process)
    )
    assert await asyncio.to_thread(started.wait, 1)
    task.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert terminated == [job]
    assert closed == [job]


def test_windows_blocking_termination_uses_job_after_leader_exit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    job = object()
    terminated: list[object] = []
    monkeypatch.setattr(sandbox_local.sys, "platform", "win32")
    monkeypatch.setattr(
        sandbox_local,
        "_terminate_windows_job",
        lambda target: terminated.append(target) or True,
    )
    monkeypatch.setattr(
        sandbox_local.subprocess,
        "run",
        lambda *_args, **_kwargs: pytest.fail("taskkill fallback must not run"),
    )
    process = SimpleNamespace(pid=42, poll=lambda: 0)

    sandbox_local._kill_blocking_process_tree(process, job)

    assert terminated == [job]


def test_windows_blocking_start_honors_early_cancellation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    job = object()
    killed: list[tuple[object, object]] = []
    cancelled = threading.Event()
    cancelled.set()

    class FakeProcess:
        pid = 42
        returncode = 0
        stdout = io.BytesIO()
        stderr = io.BytesIO()

        def wait(self, timeout: float) -> int:
            del timeout
            return 0

    process = FakeProcess()
    monkeypatch.setattr(sandbox_local.subprocess, "Popen", lambda *_args, **_kwargs: process)
    monkeypatch.setattr(sandbox_local, "_create_windows_job", lambda _pid: job)
    monkeypatch.setattr(
        sandbox_local,
        "_kill_blocking_process_tree",
        lambda target, target_job=None: killed.append((target, target_job)),
    )
    monkeypatch.setattr(sandbox_local, "_terminate_windows_job", lambda _job: True)
    monkeypatch.setattr(sandbox_local, "_close_windows_job", lambda _job: None)

    sandbox_local._blocking_subprocess_capped(
        ["ignored"],
        cwd=".",
        env={},
        creationflags=0,
        timeout=1,
        cap_out=10,
        cap_err=10,
        proc_sink={"cancelled": cancelled},
    )

    assert killed == [(process, job)]


def test_windows_blocking_process_joins_job_before_resume(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str] = []
    job = object()

    class FakeProcess:
        pid = 42
        returncode = 0
        stdout = io.BytesIO()
        stderr = io.BytesIO()

        def wait(self, timeout: float) -> int:
            del timeout
            return 0

    monkeypatch.setattr(sandbox_local.sys, "platform", "win32")
    monkeypatch.setattr(
        sandbox_local.subprocess,
        "Popen",
        lambda *_args, **_kwargs: FakeProcess(),
    )
    monkeypatch.setattr(
        sandbox_local,
        "_create_windows_job",
        lambda _pid: calls.append("assign") or job,
    )
    monkeypatch.setattr(
        sandbox_local,
        "_resume_windows_process",
        lambda _pid: calls.append("resume"),
    )
    monkeypatch.setattr(sandbox_local, "_close_windows_job", lambda _job: None)

    sandbox_local._blocking_subprocess_capped(
        ["ignored"],
        cwd=".",
        env={},
        creationflags=0,
        timeout=1,
        cap_out=10,
        cap_err=10,
        proc_sink={"cancelled": threading.Event()},
    )

    assert calls == ["assign", "resume"]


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
