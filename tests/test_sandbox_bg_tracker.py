from __future__ import annotations

import asyncio
import time
from copy import deepcopy
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.protocols.execution import ExecuteResult, LsEntry
from blade_agent.host.execution.sandbox_bg import SandboxBgTracker
from blade_agent.host.sandbox import Sandbox


class _FakeBackgroundProvider:
    def __init__(self, root: Path) -> None:
        self._root = root
        self._root.mkdir(parents=True, exist_ok=True)
        self._status_by_id: dict[str, dict[str, Any] | None] = {}
        self.stop_calls: list[str] = []

    @property
    def id(self) -> str:
        return "fake-bg"

    @property
    def root(self) -> Path:
        return self._root

    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env=None,
        sandbox_type: str = "default",
    ) -> ExecuteResult:
        del command, cwd, timeout, env, sandbox_type
        return ExecuteResult(output="", exit_code=0)

    async def read_file(self, path: str) -> str:
        return (self._root / path).read_text(encoding="utf-8")

    async def write_file(self, path: str, content: str) -> None:
        target = self._root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        del path
        return []

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def start_background(
        self,
        bg_id: str,
        command: str,
        *,
        cwd: str,
        env=None,
        sandbox_type: str = "default",
    ) -> None:
        del command, cwd, env, sandbox_type

    async def stop_background(
        self,
        bg_id: str,
        *,
        sandbox_type: str = "default",
    ) -> None:
        del sandbox_type
        self.stop_calls.append(bg_id)
        status = self._status_by_id.get(bg_id)
        if status is None:
            return
        stopped = dict(status)
        stopped["status"] = "failed"
        stopped["exit_code"] = 143
        stopped["ended_at"] = time.time()
        self._status_by_id[bg_id] = stopped

    async def read_background_status(self, bg_id: str) -> dict[str, Any] | None:
        status = self._status_by_id.get(bg_id)
        return None if status is None else deepcopy(status)

    async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str:
        path = self._tracker_background_log_path(bg_id)
        try:
            content = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return ""
        lines = content.splitlines()
        selected = lines if tail is None else lines[-max(tail, 0) :]
        return "\n".join(selected)

    def _tracker_read_background_status(self, bg_id: str) -> dict[str, Any] | None:
        status = self._status_by_id.get(bg_id)
        return None if status is None else deepcopy(status)

    def _tracker_background_log_path(self, bg_id: str) -> Path:
        return self._root / ".agent" / "bg_tasks" / bg_id / "combined.log"

    def _tracker_background_logical_path(self, bg_id: str) -> str:
        return f"/root/智能助手工作空间/test-session/.agent/bg_tasks/{bg_id}/combined.log"

    def set_running(
        self,
        bg_id: str,
        *,
        status: str = "running",
        exit_code: int | None = None,
    ) -> None:
        log_path = self._tracker_background_log_path(bg_id)
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_path.write_text("line-1\nline-2\n", encoding="utf-8")
        self._status_by_id[bg_id] = {
            "status": status,
            "started_at": time.time() - 1,
            "ended_at": None,
            "exit_code": exit_code,
            "log_path": self._tracker_background_logical_path(bg_id),
            "output_preview": ["line-1", "line-2"],
            "output_lines_count": 2,
            "elapsed_seconds": 1.0,
        }


@pytest.mark.asyncio
async def test_sandbox_bg_tracker_returns_starting_when_status_missing(
    tmp_path: Path,
) -> None:
    provider = _FakeBackgroundProvider(tmp_path)
    tracker = SandboxBgTracker(
        Sandbox(provider),
        emit_event=None,
        poll_interval_sec=0.01,
    )

    tracker.register("bg-1", "sleep 30", "missing-yet", None)
    status = tracker.get_status("bg-1")

    assert status is not None
    assert status["status"] == "starting"
    assert status["log_path"] == "/root/智能助手工作空间/test-session/.agent/bg_tasks/bg-1/combined.log"

    provider.set_running("bg-1", status="failed", exit_code=143)
    await tracker.stop_all_async()


@pytest.mark.asyncio
async def test_sandbox_bg_tracker_returns_running_status(
    tmp_path: Path,
) -> None:
    provider = _FakeBackgroundProvider(tmp_path)
    provider.set_running("bg-1")
    tracker = SandboxBgTracker(Sandbox(provider), emit_event=None, poll_interval_sec=0.01)

    tracker.register("bg-1", "sleep 30", "running-check", None)
    status = tracker.get_status("bg-1")

    assert status is not None
    assert status["status"] == "running"
    assert status["description"] == "running-check"

    await tracker.stop_all_async()


@pytest.mark.asyncio
async def test_sandbox_bg_tracker_detects_completion(tmp_path: Path) -> None:
    provider = _FakeBackgroundProvider(tmp_path)
    provider.set_running("bg-1")
    completed: list[dict[str, object]] = []

    tracker = SandboxBgTracker(Sandbox(provider), emit_event=None, poll_interval_sec=0.01)
    tracker.register("bg-1", "sleep 30", "completion-check", completed.append)

    # Simulate task completing
    provider._status_by_id["bg-1"]["status"] = "done"
    provider._status_by_id["bg-1"]["exit_code"] = 0

    await asyncio.sleep(0.05)

    assert len(completed) == 1
    assert completed[0]["status"] == "done"

    await tracker.stop_all_async()


@pytest.mark.asyncio
async def test_sandbox_bg_tracker_stop_triggers_on_complete_once(tmp_path: Path) -> None:
    provider = _FakeBackgroundProvider(tmp_path)
    provider.set_running("bg-1")
    tracker = SandboxBgTracker(Sandbox(provider), emit_event=None, poll_interval_sec=0.01)
    completed: list[dict[str, object]] = []

    tracker.register("bg-1", "sleep 30", "stop-once", completed.append)

    message = await tracker.stop("bg-1")
    assert "stopped" in message.lower()

    status = tracker.get_status("bg-1")
    assert status is not None
    assert status["status"] == "failed"
    assert len(completed) == 1

    second = await tracker.stop("bg-1")
    assert "already" in second.lower()
    assert len(completed) == 1


@pytest.mark.asyncio
async def test_sandbox_bg_tracker_drain_completed(tmp_path: Path) -> None:
    provider = _FakeBackgroundProvider(tmp_path)
    provider.set_running("bg-1")
    tracker = SandboxBgTracker(Sandbox(provider), emit_event=None, poll_interval_sec=0.01)
    tracker.register("bg-1", "echo done", "drain-test", None)

    provider._status_by_id["bg-1"]["status"] = "done"
    provider._status_by_id["bg-1"]["exit_code"] = 0

    await asyncio.sleep(0.05)

    drained = tracker.drain_completed()
    assert len(drained) == 1
    assert drained[0]["status"] == "done"

    # Second drain should be empty
    assert tracker.drain_completed() == []

    await tracker.stop_all_async()


@pytest.mark.asyncio
async def test_sandbox_bg_tracker_list_tasks(tmp_path: Path) -> None:
    provider = _FakeBackgroundProvider(tmp_path)
    provider.set_running("bg-1")
    provider.set_running("bg-2", status="done", exit_code=0)
    tracker = SandboxBgTracker(Sandbox(provider), emit_event=None, poll_interval_sec=0.01)
    tracker.register("bg-1", "cmd1", "task1", None)
    tracker.register("bg-2", "cmd2", "task2", None)

    tasks = tracker.list_tasks()
    assert len(tasks) == 2

    await tracker.stop_all_async()
