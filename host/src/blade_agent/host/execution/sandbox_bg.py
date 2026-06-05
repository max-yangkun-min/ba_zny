"""Sandbox-backed background task tracking with liveness overlay correction."""

from __future__ import annotations

import asyncio
import copy
import logging
import os
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from blade_agent.host.sandbox import DockerSandboxProvider, LocalSandboxProvider, Sandbox

logger = logging.getLogger(__name__)

_TERMINAL_STATUSES = {"done", "succeeded", "failed", "cancelled", "timeout", "lost"}
_ACTIVE_STATUSES = {"queued", "starting", "running"}


@dataclass(slots=True)
class _SandboxBgTask:
    id: str
    command: str
    description: str
    started_monotonic: float
    expected_run_nonce: str | None
    logical_log_path: str | None
    host_log_path: Path | None
    on_complete: Callable[[dict[str, object]], None] | None
    poll_task: asyncio.Task[None] | None = None
    completed: bool = False


class SandboxBgTracker:
    """Track sandbox background tasks and correct stale on-disk status in memory."""

    def __init__(
        self,
        sandbox: Sandbox,
        emit_event: Callable[[], None] | None,
        *,
        ready_timeout_sec: float = 3.0,
        poll_interval_sec: float = 1.0,
    ) -> None:
        self._sandbox = sandbox
        self._emit_event = emit_event
        self._ready_timeout_sec = ready_timeout_sec
        self._poll_interval_sec = poll_interval_sec
        self._tasks: dict[str, _SandboxBgTask] = {}
        self._completed_queue: list[str] = []
        self._output_read: set[str] = set()
        self._completion_event = asyncio.Event()

    def register(
        self,
        bg_id: str,
        command: str,
        description: str,
        on_complete: Callable[[dict[str, object]], None] | None,
    ) -> None:
        existing = self._tasks.get(bg_id)
        if existing is not None and existing.poll_task is not None:
            existing.poll_task.cancel()

        # 同 bg_id 重新 register：清理旧 bookkeeping，否则旧 _output_read/
        # _completed_queue 残留会让新 run 的 completion 被 drain_completed
        # 跳过，上层丢失完成通知。
        self._output_read.discard(bg_id)
        self._completed_queue = [b for b in self._completed_queue if b != bg_id]

        task = _SandboxBgTask(
            id=bg_id,
            command=command,
            description=description,
            started_monotonic=time.monotonic(),
            expected_run_nonce=self._expected_run_nonce(bg_id),
            logical_log_path=self._logical_log_path(bg_id),
            host_log_path=self._host_log_path(bg_id),
            on_complete=on_complete,
        )
        self._tasks[bg_id] = task
        task.poll_task = asyncio.create_task(
            self._poll_until_complete(bg_id),
            name=f"sandbox-bg:{bg_id}",
        )

    def get_status(self, bg_id: str) -> dict[str, object] | None:
        task = self._tasks.get(bg_id)
        if task is None:
            return None

        raw_status = self._read_status(bg_id)
        if raw_status is not None and task.expected_run_nonce is None:
            task.expected_run_nonce = self._normalize_run_nonce(raw_status.get("run_nonce"))
        output_lines = self._read_log_lines(task.host_log_path)
        return self._overlay_status(task, raw_status, output_lines)

    def get_output(self, bg_id: str, *, tail: int | None = None) -> str | None:
        task = self._tasks.get(bg_id)
        if task is None:
            return None
        self._output_read.add(bg_id)
        lines = self._read_log_lines(task.host_log_path)
        selected = lines if tail is None else lines[-max(tail, 0) :]
        return "\n".join(selected)

    async def stop(self, bg_id: str) -> str:
        status = self.get_status(bg_id)
        if status is None:
            return f"Task '{bg_id}' not found"
        if self._is_terminal_status(status):
            return f"Task '{bg_id}' is already {status['status']}"

        task = self._tasks[bg_id]
        await self._sandbox.stop_background(bg_id)
        if task.poll_task is not None:
            task.poll_task.cancel()
            await asyncio.gather(task.poll_task, return_exceptions=True)
            task.poll_task = None

        terminal = await self._wait_for_terminal_status(bg_id)
        if self._is_terminal_status(terminal):
            self._mark_completed(bg_id, terminal)
            return f"Task '{bg_id}' stopped"
        # stop 是 no-op（如控制文件损坏），进程仍在跑。恢复轮询让调用方继续监控，
        # 不要伪造 completed，避免调用者误以为任务已结束。
        task.poll_task = asyncio.create_task(
            self._poll_until_complete(bg_id),
            name=f"sandbox-bg:{bg_id}",
        )
        return (
            f"Task '{bg_id}' stop signal delivered but process still running; "
            "monitoring resumed"
        )

    def stop_all(self) -> None:
        active_ids = [
            task_id
            for task_id, status in (
                (task_id, self.get_status(task_id)) for task_id in self._tasks
            )
            if status is not None and not self._is_terminal_status(status)
        ]
        if not active_ids:
            return

        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            asyncio.run(self.stop_all_async())
            return

        loop.create_task(self.stop_all_async(), name="sandbox-bg:stop-all")

    async def stop_all_async(self) -> None:
        active_ids = [
            task_id
            for task_id, status in (
                (task_id, self.get_status(task_id)) for task_id in self._tasks
            )
            if status is not None and not self._is_terminal_status(status)
        ]
        terminal_tasks = [
            task
            for task_id, task in self._tasks.items()
            if task_id not in active_ids and task.poll_task is not None and not task.poll_task.done()
        ]
        for task in terminal_tasks:
            task.poll_task.cancel()
        if terminal_tasks:
            await asyncio.gather(
                *(task.poll_task for task in terminal_tasks if task.poll_task is not None),
                return_exceptions=True,
            )
            for task in terminal_tasks:
                task.poll_task = None
        if not active_ids:
            return
        await asyncio.gather(*(self.stop(task_id) for task_id in active_ids), return_exceptions=True)
        remaining_tasks = [
            task
            for task in self._tasks.values()
            if task.poll_task is not None and not task.poll_task.done()
        ]
        for task in remaining_tasks:
            task.poll_task.cancel()
        if remaining_tasks:
            await asyncio.gather(
                *(task.poll_task for task in remaining_tasks if task.poll_task is not None),
                return_exceptions=True,
            )
            for task in remaining_tasks:
                task.poll_task = None

    def drain_completed(self) -> list[dict[str, object]]:
        drained: list[dict[str, object]] = []
        for bg_id in self._completed_queue:
            if bg_id in self._output_read:
                continue
            status = self.get_status(bg_id)
            if status is not None:
                drained.append({"task_id": bg_id, **status})
            self._output_read.add(bg_id)
        self._completed_queue.clear()
        self._completion_event.clear()
        return drained

    def list_tasks(self) -> list[dict[str, object]]:
        return [status for task_id in self._tasks if (status := self.get_status(task_id)) is not None]

    def has_running(self) -> bool:
        return any(
            str(status.get("status")) in _ACTIVE_STATUSES
            for task_id in self._tasks
            if (status := self.get_status(task_id)) is not None
        )

    def has_completed(self) -> bool:
        return bool(self._completed_queue)

    async def wait_for_completion(self, *, timeout: float | None = None) -> bool:
        if self._completed_queue:
            return True
        try:
            await asyncio.wait_for(self._completion_event.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            return False
        return bool(self._completed_queue)

    async def _poll_until_complete(self, bg_id: str) -> None:
        try:
            while True:
                status = self.get_status(bg_id)
                if status is None:
                    return
                if self._is_terminal_status(status):
                    self._mark_completed(bg_id, status)
                    return
                await asyncio.sleep(self._poll_interval_sec)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Sandbox background poll failed for %s", bg_id)

    async def _wait_for_terminal_status(self, bg_id: str) -> dict[str, object]:
        """Stop 后等终态；若 5s 内进程仍活着不要伪造 failed。

        stop 发 SIGKILL 后进程通常 ≤ 1s 就退出。若 5s 仍未退出并且 liveness
        仍判定活着，说明 stop 实际上是 no-op（控制文件损坏、pgid 不可达等），
        直接把当前 disk 状态（running/starting）返回给上层，避免让调用者以
        为"已完成"而停止监控一个仍在运行的进程。
        """
        deadline = time.monotonic() + 5.0
        fallback: dict[str, object] | None = None
        while time.monotonic() < deadline:
            status = self.get_status(bg_id)
            if status is None:
                break
            fallback = status
            if self._is_terminal_status(status):
                return status
            await asyncio.sleep(0.1)
        if fallback is not None and str(fallback.get("status")) in _ACTIVE_STATUSES:
            return fallback
        return fallback or self._overlay_failed(self._tasks[bg_id], None, note="pgroup_lost")

    def _mark_completed(self, bg_id: str, status: dict[str, object]) -> None:
        task = self._tasks.get(bg_id)
        if task is None or task.completed:
            return
        task.completed = True
        if bg_id not in self._completed_queue:
            self._completed_queue.append(bg_id)
        self._completion_event.set()
        if self._emit_event is not None:
            try:
                self._emit_event()
            except Exception:
                logger.exception("Sandbox background event emitter failed for %s", bg_id)
        if task.on_complete is not None:
            try:
                task.on_complete(dict(status))
            except Exception:
                logger.exception("Sandbox background completion callback failed for %s", bg_id)

    def _overlay_status(
        self,
        task: _SandboxBgTask,
        raw_status: dict[str, Any] | None,
        output_lines: list[str],
    ) -> dict[str, object]:
        if raw_status is None:
            if time.monotonic() - task.started_monotonic < self._ready_timeout_sec:
                return self._placeholder_status(task, output_lines)
            # 超出 ready 窗口但磁盘读不到 status.json：可能是 supervisor 真丢失，
            # 也可能是瞬时读失败（OSError / 半写 JSON）。直接判 failed 会把
            # 正在运行的任务误毙——先做容器级 liveness 探测（仅检查容器是否
            # 仍在跑，不依赖 pgid 因为我们拿不到）。容器活 → 保留 placeholder
            # running；容器死才 overlay supervisor_missing。
            if self._check_container_alive():
                return self._placeholder_status(
                    task,
                    output_lines,
                    extra={"note": "status_unreadable_but_alive"},
                )
            return self._overlay_failed(task, output_lines, note="supervisor_missing")

        expected_nonce = task.expected_run_nonce
        current_nonce = self._normalize_run_nonce(raw_status.get("run_nonce"))
        if expected_nonce is not None and current_nonce != expected_nonce:
            return self._placeholder_status(
                task,
                output_lines,
                extra={"note": "run_nonce_mismatch"},
            )

        raw_state = str(raw_status.get("status") or "starting")
        if raw_state in _TERMINAL_STATUSES:
            return self._build_status(task, raw_status, output_lines)

        alive, note = self._check_liveness(task.id, raw_status)
        if alive:
            return self._build_status(task, raw_status, output_lines)
        return self._overlay_failed(task, output_lines, note=note or "pgroup_lost")

    def _placeholder_status(
        self,
        task: _SandboxBgTask,
        output_lines: list[str],
        *,
        extra: dict[str, Any] | None = None,
    ) -> dict[str, object]:
        return {
            "id": task.id,
            "command": task.command,
            "description": task.description,
            "status": "starting",
            "legacy_status": "running",
            "exit_code": None,
            "pid": None,
            "pgid": None,
            "elapsed_seconds": round(time.monotonic() - task.started_monotonic, 1),
            "output_lines_count": len(output_lines),
            "output_preview": output_lines[-5:],
            "log_path": task.logical_log_path,
            "extra": copy.deepcopy(extra),
        }

    def _overlay_failed(
        self,
        task: _SandboxBgTask,
        output_lines: list[str] | dict[str, object] | None,
        *,
        note: str,
    ) -> dict[str, object]:
        lines = output_lines if isinstance(output_lines, list) else self._read_log_lines(task.host_log_path)
        fallback = output_lines if isinstance(output_lines, dict) else None
        exit_code = None if fallback is None else fallback.get("exit_code")
        return {
            "id": task.id,
            "command": task.command,
            "description": task.description,
            "status": "lost" if note in {"supervisor_missing", "pgroup_lost", "container_gone"} else "failed",
            "legacy_status": "failed",
            "exit_code": exit_code,
            "pid": None if fallback is None else fallback.get("pid"),
            "pgid": None if fallback is None else fallback.get("pgid"),
            "elapsed_seconds": round(time.monotonic() - task.started_monotonic, 1),
            "output_lines_count": len(lines),
            "output_preview": lines[-5:],
            "log_path": task.logical_log_path,
            "extra": {"note": note},
        }

    def _build_status(
        self,
        task: _SandboxBgTask,
        raw_status: dict[str, Any],
        output_lines: list[str],
    ) -> dict[str, object]:
        started_at = self._coerce_float(raw_status.get("started_at"))
        ended_at = self._coerce_float(raw_status.get("ended_at"))
        if started_at is not None:
            elapsed = (ended_at or time.time()) - started_at
        else:
            elapsed = time.monotonic() - task.started_monotonic
        return {
            "id": task.id,
            "command": task.command,
            "description": task.description,
            "status": str(raw_status.get("status") or "starting"),
            "legacy_status": str(
                raw_status.get("legacy_status")
                or self._legacy_status(str(raw_status.get("status") or "starting"))
            ),
            "exit_code": raw_status.get("exit_code"),
            "pid": raw_status.get("pid"),
            "pgid": raw_status.get("pgid"),
            "elapsed_seconds": round(max(elapsed, 0.0), 1),
            "output_lines_count": len(output_lines),
            "output_preview": output_lines[-5:],
            "log_path": raw_status.get("log_path") or task.logical_log_path,
            "started_at": started_at,
            "finished_at": ended_at,
            "heartbeat_at": self._heartbeat_at(task.id),
            "extra": copy.deepcopy(raw_status.get("extra")),
        }

    def _read_status(self, bg_id: str) -> dict[str, Any] | None:
        provider = self._sandbox.provider
        custom = getattr(provider, "_tracker_read_background_status", None)
        if callable(custom):
            result = custom(bg_id)
            return copy.deepcopy(result) if result is not None else None

        if isinstance(provider, DockerSandboxProvider):
            result = provider._read_background_status_file(bg_id)
            return copy.deepcopy(result) if result is not None else None

        return None

    def _expected_run_nonce(self, bg_id: str) -> str | None:
        provider = self._sandbox.provider
        custom = getattr(provider, "_tracker_expected_run_nonce", None)
        if callable(custom):
            return self._normalize_run_nonce(custom(bg_id))
        if isinstance(provider, DockerSandboxProvider):
            return self._normalize_run_nonce(provider._background_run_nonces.get(bg_id))
        if isinstance(provider, LocalSandboxProvider):
            metadata = provider._bg_metadata.get(bg_id)
            return None if metadata is None else self._normalize_run_nonce(metadata.run_nonce)
        return None

    def _logical_log_path(self, bg_id: str) -> str | None:
        provider = self._sandbox.provider
        custom = getattr(provider, "_tracker_background_logical_path", None)
        if callable(custom):
            value = custom(bg_id)
            return None if value is None else str(value)
        if isinstance(provider, DockerSandboxProvider):
            return provider._background_logical_path(bg_id)
        if isinstance(provider, LocalSandboxProvider):
            metadata = provider._bg_metadata.get(bg_id)
            if metadata is not None:
                return str(metadata.log_path)
        return None

    def _host_log_path(self, bg_id: str) -> Path | None:
        provider = self._sandbox.provider
        custom = getattr(provider, "_tracker_background_log_path", None)
        if callable(custom):
            value = custom(bg_id)
            return None if value is None else Path(value)
        if hasattr(provider, "_background_log_path"):
            return Path(provider._background_log_path(bg_id))
        if isinstance(provider, LocalSandboxProvider):
            metadata = provider._bg_metadata.get(bg_id)
            if metadata is not None:
                return metadata.log_path
        return None

    def _check_container_alive(self) -> bool:
        """容器级存活（不依赖 raw_status/pgid）。瞬时故障保守返 True。"""
        provider = self._sandbox.provider
        custom = getattr(provider, "_tracker_check_container_alive", None)
        if callable(custom):
            return bool(custom())
        if isinstance(provider, DockerSandboxProvider):
            container = provider._containers.get("default")
            if container is None:
                return False
            try:
                import docker.errors
            except ImportError:
                docker_errors_not_found: type[Exception] | None = None
            else:
                docker_errors_not_found = docker.errors.NotFound
            try:
                container.reload()
            except Exception as exc:
                if docker_errors_not_found is not None and isinstance(
                    exc, docker_errors_not_found,
                ):
                    return False
                logger.debug("transient container reload error: %s", exc)
                return True
            return getattr(container, "status", None) == "running"
        if isinstance(provider, LocalSandboxProvider):
            # 本地沙盒没有容器概念；若 LocalSandbox 存在即视为"host 活着"
            return True
        # 未知 provider 保守返回 True，避免误判
        return True

    def _check_liveness(
        self,
        bg_id: str,
        raw_status: dict[str, Any],
    ) -> tuple[bool, str | None]:
        provider = self._sandbox.provider
        custom = getattr(provider, "_tracker_check_background_liveness", None)
        if callable(custom):
            return custom(bg_id, copy.deepcopy(raw_status))

        if isinstance(provider, DockerSandboxProvider):
            container = provider._containers.get("default")
            if container is None:
                return False, "container_gone"
            try:
                import docker.errors
            except ImportError:
                docker_errors_not_found: type[Exception] | None = None
            else:
                docker_errors_not_found = docker.errors.NotFound
            try:
                container.reload()
            except Exception as exc:
                if docker_errors_not_found is not None and isinstance(
                    exc, docker_errors_not_found,
                ):
                    return False, "container_gone"
                # 瞬时 Docker daemon/socket 抖动：保守视为仍活，避免把 running
                # 任务误判为终态并触发 on_complete
                logger.debug(
                    "transient docker reload error for bg %s: %s", bg_id, exc,
                )
                return True, None
            if getattr(container, "status", None) != "running":
                return False, "container_gone"
            pgid = raw_status.get("pgid")
            if not isinstance(pgid, int) or pgid <= 0:
                return False, "pgroup_lost"
            try:
                exit_code, _ = container.exec_run(
                    cmd=["kill", "-0", "--", f"-{pgid}"],
                )
            except Exception as exc:
                # 与上同逻辑：exec_run 的瞬时失败不视为终态
                logger.debug(
                    "transient docker exec_run error for bg %s: %s", bg_id, exc,
                )
                return True, None
            return exit_code == 0, None if exit_code == 0 else "pgroup_lost"

        if isinstance(provider, LocalSandboxProvider):
            pid = raw_status.get("pid")
            if not isinstance(pid, int) or pid <= 0:
                return False, "pgroup_lost"
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return False, "pgroup_lost"
            except PermissionError:
                return True, None
            return True, None

        return True, None

    def _heartbeat_at(self, bg_id: str) -> float | None:
        provider = self._sandbox.provider
        background_dir_fn = getattr(provider, "_background_dir", None)
        if not callable(background_dir_fn):
            return None
        try:
            value = Path(background_dir_fn(bg_id), "heartbeat").read_text(
                encoding="utf-8",
                errors="replace",
            )
        except (FileNotFoundError, OSError):
            return None
        return self._coerce_float(value.strip())

    @staticmethod
    def _read_log_lines(path: Path | None) -> list[str]:
        if path is None:
            return []
        try:
            content = path.read_text(encoding="utf-8", errors="replace")
        except FileNotFoundError:
            return []
        return content.replace("\r\n", "\n").splitlines()

    @staticmethod
    def _coerce_float(value: Any) -> float | None:
        if value is None:
            return None
        try:
            return float(value)
        except (TypeError, ValueError):
            return None

    @staticmethod
    def _normalize_run_nonce(value: Any) -> str | None:
        if value is None:
            return None
        text = str(value).strip()
        return text or None

    @staticmethod
    def _legacy_status(status: str) -> str:
        if status == "succeeded":
            return "done"
        if status in {"failed", "cancelled", "timeout", "lost"}:
            return "failed"
        return "running"

    @staticmethod
    def _is_terminal_status(status: dict[str, object]) -> bool:
        return str(status.get("status")) in _TERMINAL_STATUSES
