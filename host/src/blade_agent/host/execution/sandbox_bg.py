"""Sandbox-backed background task tracking.

Simplified: status comes from the provider's in-memory stream state,
not from disk polling + liveness overlay.
"""

from __future__ import annotations

import asyncio
import copy
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from blade_agent.host.sandbox import DockerSandboxProvider, Sandbox

logger = logging.getLogger(__name__)

_TERMINAL_STATUSES = {"done", "succeeded", "failed", "cancelled", "timeout", "lost"}


@dataclass(slots=True)
class _SandboxBgTask:
    id: str
    command: str
    description: str
    started_monotonic: float
    logical_log_path: str | None
    host_log_path: Path | None
    on_complete: Callable[[dict[str, object]], None] | None
    poll_task: asyncio.Task[None] | None = None
    completed: bool = False


class SandboxBgTracker:
    """Track sandbox background tasks using provider's in-memory status."""

    def __init__(
        self,
        sandbox: Sandbox,
        emit_event: Callable[[], None] | None,
        *,
        poll_interval_sec: float = 1.0,
        ready_timeout_sec: float = 3.0,
    ) -> None:
        del ready_timeout_sec
        self._sandbox = sandbox
        self._emit_event = emit_event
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

        self._output_read.discard(bg_id)
        self._completed_queue = [b for b in self._completed_queue if b != bg_id]

        task = _SandboxBgTask(
            id=bg_id,
            command=command,
            description=description,
            started_monotonic=time.monotonic(),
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
        if raw_status is None:
            elapsed = time.monotonic() - task.started_monotonic
            return {
                "id": bg_id,
                "command": task.command,
                "description": task.description,
                "status": "starting",
                "legacy_status": "running",
                "exit_code": None,
                "elapsed_seconds": round(elapsed, 1),
                "output_lines_count": 0,
                "output_preview": [],
                "log_path": task.logical_log_path,
                "extra": None,
            }

        status_str = str(raw_status.get("status") or "starting")
        elapsed = raw_status.get("elapsed_seconds") or round(
            time.monotonic() - task.started_monotonic, 1,
        )
        return {
            "id": bg_id,
            "command": task.command,
            "description": task.description,
            "status": status_str,
            "legacy_status": self._legacy_status(status_str),
            "exit_code": raw_status.get("exit_code"),
            "elapsed_seconds": elapsed,
            "output_lines_count": raw_status.get("output_lines_count", 0),
            "output_preview": raw_status.get("output_preview", []),
            "log_path": raw_status.get("log_path") or task.logical_log_path,
            "started_at": raw_status.get("started_at"),
            "finished_at": raw_status.get("ended_at"),
            "extra": None,
        }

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
        if str(status.get("status")) in _TERMINAL_STATUSES:
            return f"Task '{bg_id}' is already {status['status']}"

        task = self._tasks[bg_id]
        await self._sandbox.stop_background(bg_id)

        if task.poll_task is not None:
            task.poll_task.cancel()
            await asyncio.gather(task.poll_task, return_exceptions=True)
            task.poll_task = None

        # Wait for stream reader to detect process exit
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            new_status = self.get_status(bg_id)
            if new_status is not None and str(new_status.get("status")) in _TERMINAL_STATUSES:
                self._mark_completed(bg_id, new_status)
                return f"Task '{bg_id}' stopped"
            await asyncio.sleep(0.2)

        # Force mark as stopped
        forced = self.get_status(bg_id) or {}
        forced["status"] = "failed"
        self._mark_completed(bg_id, forced)
        return f"Task '{bg_id}' stopped (forced)"

    def stop_all(self) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            asyncio.run(self.stop_all_async())
            return
        loop.create_task(self.stop_all_async(), name="sandbox-bg:stop-all")

    async def stop_all_async(self) -> None:
        active_ids = [
            task_id
            for task_id in self._tasks
            if (status := self.get_status(task_id)) is not None
            and str(status.get("status")) not in _TERMINAL_STATUSES
        ]
        # Cancel poll tasks for already-terminal tasks
        for task_id, task in self._tasks.items():
            if task_id not in active_ids and task.poll_task is not None and not task.poll_task.done():
                task.poll_task.cancel()
        if not active_ids:
            return
        await asyncio.gather(
            *(self.stop(task_id) for task_id in active_ids),
            return_exceptions=True,
        )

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
        return [
            status
            for task_id in self._tasks
            if (status := self.get_status(task_id)) is not None
        ]

    def has_running(self) -> bool:
        return any(
            str(status.get("status")) not in _TERMINAL_STATUSES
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
                if str(status.get("status")) in _TERMINAL_STATUSES:
                    self._mark_completed(bg_id, status)
                    return
                await asyncio.sleep(self._poll_interval_sec)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Sandbox background poll failed for %s", bg_id)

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
        self._schedule_prune(bg_id)

    def _schedule_prune(self, bg_id: str, delay: float = 60.0) -> None:
        async def _prune() -> None:
            await asyncio.sleep(delay)
            task = self._tasks.get(bg_id)
            if task is None or not task.completed:
                return
            if bg_id in self._completed_queue and bg_id not in self._output_read:
                self._schedule_prune(bg_id, delay=delay)
                return
            del self._tasks[bg_id]
            self._output_read.discard(bg_id)

        try:
            asyncio.get_running_loop().create_task(
                _prune(), name=f"sandbox-bg-prune:{bg_id}"
            )
        except RuntimeError:
            pass

    def _read_status(self, bg_id: str) -> dict[str, Any] | None:
        provider = self._sandbox.provider
        custom = getattr(provider, "_tracker_read_background_status", None)
        if callable(custom):
            result = custom(bg_id)
            return copy.deepcopy(result) if result is not None else None
        if isinstance(provider, DockerSandboxProvider):
            result = provider._tracker_read_background_status(bg_id)
            return copy.deepcopy(result) if result is not None else None
        return None

    def _logical_log_path(self, bg_id: str) -> str | None:
        provider = self._sandbox.provider
        custom = getattr(provider, "_tracker_background_logical_path", None)
        if callable(custom):
            value = custom(bg_id)
            return None if value is None else str(value)
        if isinstance(provider, DockerSandboxProvider):
            return provider._background_logical_path(bg_id)
        return None

    def _host_log_path(self, bg_id: str) -> Path | None:
        provider = self._sandbox.provider
        custom = getattr(provider, "_tracker_background_log_path", None)
        if callable(custom):
            value = custom(bg_id)
            return None if value is None else Path(value)
        if hasattr(provider, "_background_log_path"):
            return Path(provider._background_log_path(bg_id))
        return None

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
    def _legacy_status(status: str) -> str:
        if status in {"done", "succeeded"}:
            return "done"
        if status in {"failed", "cancelled", "timeout", "lost"}:
            return "failed"
        return "running"
