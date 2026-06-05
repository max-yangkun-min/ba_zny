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
        self._expected_run_nonces: dict[str, str | None] = {}
        self._container_alive: dict[str, bool] = {}
        self._pgroup_alive: dict[str, bool] = {}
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
        self._container_alive.setdefault(bg_id, True)
        self._pgroup_alive.setdefault(bg_id, True)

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
        self._pgroup_alive[bg_id] = False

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

    def _tracker_expected_run_nonce(self, bg_id: str) -> str | None:
        return self._expected_run_nonces.get(bg_id)

    def _tracker_background_log_path(self, bg_id: str) -> Path:
        return self._root / ".agent" / "bg_tasks" / bg_id / "combined.log"

    def _tracker_background_logical_path(self, bg_id: str) -> str:
        return f"/root/智能助手工作空间/test-session/.agent/bg_tasks/{bg_id}/combined.log"

    def _tracker_check_background_liveness(
        self,
        bg_id: str,
        raw_status: dict[str, Any],
    ) -> tuple[bool, str | None]:
        del raw_status
        if not self._container_alive.get(bg_id, True):
            return False, "container_gone"
        if not self._pgroup_alive.get(bg_id, True):
            return False, "pgroup_lost"
        return True, None

    def _tracker_check_container_alive(self) -> bool:
        # 整体容器状态：任一 bg_id 标记 container_alive=False 即视为容器不活
        return all(self._container_alive.values()) if self._container_alive else True

    def set_running(
        self,
        bg_id: str,
        *,
        run_nonce: str,
        status: str = "running",
        exit_code: int | None = None,
    ) -> None:
        self._expected_run_nonces[bg_id] = run_nonce
        self._container_alive[bg_id] = True
        self._pgroup_alive[bg_id] = True
        log_path = self._tracker_background_log_path(bg_id)
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_path.write_text("line-1\nline-2\n", encoding="utf-8")
        self._status_by_id[bg_id] = {
            "run_nonce": run_nonce,
            "status": status,
            "legacy_status": "done" if status == "done" else status,
            "started_at": time.time() - 1,
            "ended_at": None,
            "pid": 101,
            "pgid": 101,
            "exit_code": exit_code,
            "log_path": self._tracker_background_logical_path(bg_id),
            "extra": None,
        }


@pytest.mark.asyncio
async def test_sandbox_bg_tracker_returns_starting_when_status_missing_within_ready_window(
    tmp_path: Path,
) -> None:
    provider = _FakeBackgroundProvider(tmp_path)
    tracker = SandboxBgTracker(
        Sandbox(provider),
        emit_event=None,
        ready_timeout_sec=0.2,
        poll_interval_sec=0.01,
    )

    tracker.register("bg-1", "sleep 30", "missing-yet", None)
    status = tracker.get_status("bg-1")

    assert status is not None
    assert status["status"] == "starting"
    assert status["log_path"] == "/root/智能助手工作空间/test-session/.agent/bg_tasks/bg-1/combined.log"
    assert status["extra"] is None

    await tracker.stop_all_async()


@pytest.mark.asyncio
async def test_sandbox_bg_tracker_marks_failed_when_status_missing_after_ready_window(
    tmp_path: Path,
) -> None:
    provider = _FakeBackgroundProvider(tmp_path)
    # 容器必须标记为已死，否则 tracker 会走"status unreadable but alive"分支
    # 保留 placeholder（正是为了避免瞬时读失败把 running 任务误毙）。
    provider._container_alive["bg-1"] = False
    tracker = SandboxBgTracker(
        Sandbox(provider),
        emit_event=None,
        ready_timeout_sec=0.01,
        poll_interval_sec=0.01,
    )

    tracker.register("bg-1", "sleep 30", "missing-too-long", None)
    await asyncio.sleep(0.03)

    status = tracker.get_status("bg-1")
    assert status is not None
    assert status["status"] == "lost"
    assert status["extra"] == {"note": "supervisor_missing"}

    await tracker.stop_all_async()


@pytest.mark.asyncio
async def test_sandbox_bg_tracker_keeps_running_when_status_unreadable_but_container_alive(
    tmp_path: Path,
) -> None:
    """P2 修复：瞬时 status.json 读失败 + 容器仍活 → 保留 placeholder，不 overlay failed。"""
    provider = _FakeBackgroundProvider(tmp_path)
    # 容器仍活、但 status.json 不存在（模拟 OSError 瞬时失败返回 None）
    tracker = SandboxBgTracker(
        Sandbox(provider),
        emit_event=None,
        ready_timeout_sec=0.01,
        poll_interval_sec=0.01,
    )

    tracker.register("bg-1", "sleep 30", "transient-read-fail", None)
    await asyncio.sleep(0.03)

    status = tracker.get_status("bg-1")
    assert status is not None
    assert status["status"] == "starting"
    assert status["extra"] == {"note": "status_unreadable_but_alive"}

    await tracker.stop_all_async()


@pytest.mark.asyncio
async def test_sandbox_bg_tracker_treats_run_nonce_mismatch_as_starting_placeholder(
    tmp_path: Path,
) -> None:
    provider = _FakeBackgroundProvider(tmp_path)
    provider.set_running("bg-1", run_nonce="nonce-1")
    tracker = SandboxBgTracker(Sandbox(provider), emit_event=None, poll_interval_sec=0.01)

    tracker.register("bg-1", "sleep 30", "nonce-check", None)
    running = tracker.get_status("bg-1")
    assert running is not None
    assert running["status"] == "running"

    updated = dict(provider._status_by_id["bg-1"] or {})
    updated["run_nonce"] = "nonce-2"
    provider._status_by_id["bg-1"] = updated

    status = tracker.get_status("bg-1")
    assert status is not None
    assert status["status"] == "starting"
    assert status["extra"] == {"note": "run_nonce_mismatch"}

    await tracker.stop_all_async()


@pytest.mark.asyncio
async def test_sandbox_bg_tracker_marks_failed_when_container_disappears(
    tmp_path: Path,
) -> None:
    provider = _FakeBackgroundProvider(tmp_path)
    provider.set_running("bg-1", run_nonce="nonce-1")
    provider._container_alive["bg-1"] = False
    tracker = SandboxBgTracker(Sandbox(provider), emit_event=None, poll_interval_sec=0.01)

    tracker.register("bg-1", "sleep 30", "container-gone", None)
    status = tracker.get_status("bg-1")

    assert status is not None
    assert status["status"] == "lost"
    assert status["extra"] == {"note": "container_gone"}

    await tracker.stop_all_async()


@pytest.mark.asyncio
async def test_sandbox_bg_tracker_marks_failed_when_process_group_is_lost(
    tmp_path: Path,
) -> None:
    provider = _FakeBackgroundProvider(tmp_path)
    provider.set_running("bg-1", run_nonce="nonce-1")
    provider._pgroup_alive["bg-1"] = False
    tracker = SandboxBgTracker(Sandbox(provider), emit_event=None, poll_interval_sec=0.01)

    tracker.register("bg-1", "sleep 30", "pgroup-lost", None)
    status = tracker.get_status("bg-1")

    assert status is not None
    assert status["status"] == "lost"
    assert status["extra"] == {"note": "pgroup_lost"}

    await tracker.stop_all_async()


@pytest.mark.asyncio
async def test_sandbox_bg_tracker_stop_triggers_on_complete_once(tmp_path: Path) -> None:
    provider = _FakeBackgroundProvider(tmp_path)
    provider.set_running("bg-1", run_nonce="nonce-1")
    tracker = SandboxBgTracker(Sandbox(provider), emit_event=None, poll_interval_sec=0.01)
    completed: list[dict[str, object]] = []

    tracker.register("bg-1", "sleep 30", "stop-once", completed.append)

    message = await tracker.stop("bg-1")
    assert message == "Task 'bg-1' stopped"

    status = tracker.get_status("bg-1")
    assert status is not None
    assert status["status"] == "failed"
    assert completed == [status]

    second = await tracker.stop("bg-1")
    assert second == "Task 'bg-1' is already failed"
    assert completed == [status]
