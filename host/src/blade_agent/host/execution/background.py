"""Background subprocess manager."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import TextIO

logger = logging.getLogger(__name__)


class BgTaskStatus(str, Enum):
    RUNNING = "running"
    DONE = "done"
    FAILED = "failed"


@dataclass
class BgTask:
    id: str
    command: str
    description: str = ""
    status: BgTaskStatus = BgTaskStatus.RUNNING
    output_lines: list[str] = field(default_factory=list)
    exit_code: int | None = None
    started_at: float = 0.0
    started_monotonic: float = 0.0
    finished_at: float | None = None
    finished_monotonic: float | None = None
    log_path: Path | None = None
    _process: asyncio.subprocess.Process | None = field(default=None, repr=False)
    _reader_task: asyncio.Task[None] | None = field(default=None, repr=False)
    _on_complete: Callable[[dict[str, object]], None] | None = field(default=None, repr=False)
    _log_handle: TextIO | None = field(default=None, repr=False)


class BackgroundManager:
    """Manage long-running shell commands."""

    def __init__(self, max_output_lines: int = 500) -> None:
        self._tasks: dict[str, BgTask] = {}
        self._counter = 0
        self._max_output_lines = max_output_lines
        self._completed_queue: list[str] = []
        self._output_read: set[str] = set()
        self._completion_event = asyncio.Event()

    async def run(
        self,
        command: str,
        *,
        description: str = "",
        task_id: str | None = None,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        log_path: str | Path | None = None,
        on_complete: Callable[[dict[str, object]], None] | None = None,
    ) -> str:
        tid = task_id or self._next_task_id()
        resolved_log_path = Path(log_path).resolve() if log_path is not None else None
        log_handle: TextIO | None = None
        if resolved_log_path is not None:
            resolved_log_path.parent.mkdir(parents=True, exist_ok=True)
            log_handle = resolved_log_path.open("w", encoding="utf-8", buffering=1)
        try:
            process = await asyncio.create_subprocess_shell(
                command,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                cwd=cwd or None,
                env={**os.environ, **dict(env or {})},
            )
        except Exception:
            if log_handle is not None:
                log_handle.close()
            raise
        task = BgTask(
            id=tid,
            command=command,
            description=description,
            status=BgTaskStatus.RUNNING,
            started_at=time.time(),
            started_monotonic=time.monotonic(),
            log_path=resolved_log_path,
            _process=process,
            _on_complete=on_complete,
            _log_handle=log_handle,
        )
        self._tasks[tid] = task
        task._reader_task = asyncio.create_task(self._read_output(task))
        return tid

    async def _read_output(self, task: BgTask) -> None:
        try:
            assert task._process is not None and task._process.stdout is not None

            async def read_stream() -> None:
                assert task._process is not None and task._process.stdout is not None
                while line := await task._process.stdout.readline():
                    self._record_output_line(task, line)

            stream_task = asyncio.create_task(read_stream())
            await task._process.wait()
            if not stream_task.done():
                try:
                    await asyncio.wait_for(stream_task, timeout=0.1)
                except asyncio.TimeoutError:
                    stream_task.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await stream_task
            task.exit_code = task._process.returncode
            task.status = BgTaskStatus.DONE if task.exit_code == 0 else BgTaskStatus.FAILED
            task.finished_at = time.time()
            task.finished_monotonic = time.monotonic()
            self._mark_completed(task)
        except Exception as exc:
            logger.exception("Background task %s failed while reading output", task.id)
            task.status = BgTaskStatus.FAILED
            task.output_lines.append(f"[ERROR] {exc}")
            task.finished_at = time.time()
            task.finished_monotonic = time.monotonic()
            self._mark_completed(task)
        finally:
            if task._log_handle is not None:
                task._log_handle.close()
                task._log_handle = None
            self._close_process_transport(task._process)
            task._process = None
            task._reader_task = None

    def _record_output_line(self, task: BgTask, line: bytes) -> None:
        decoded = line.decode("utf-8", errors="replace")
        if task._log_handle is not None:
            task._log_handle.write(decoded)
        decoded = decoded.rstrip("\n")
        if len(task.output_lines) < self._max_output_lines:
            task.output_lines.append(decoded)
        elif len(task.output_lines) == self._max_output_lines:
            task.output_lines.append("... (output truncated)")

    def _mark_completed(self, task: BgTask) -> None:
        status = self.get_status(task.id)
        if task.id not in self._completed_queue:
            self._completed_queue.append(task.id)
        self._completion_event.set()
        if task._on_complete is not None and status is not None:
            try:
                task._on_complete(status)
            except Exception:
                logger.exception(
                    "Background completion callback failed for task %s",
                    task.id,
                )

    def get_status(self, task_id: str) -> dict[str, object] | None:
        task = self._tasks.get(task_id)
        if task is None:
            return None
        elapsed = (task.finished_monotonic or time.monotonic()) - task.started_monotonic
        return {
            "id": task.id,
            "command": task.command,
            "description": task.description,
            "status": task.status.value,
            "exit_code": task.exit_code,
            "elapsed_seconds": round(elapsed, 1),
            "output_lines_count": len(task.output_lines),
            "output_preview": task.output_lines[-5:],
            "log_path": str(task.log_path) if task.log_path is not None else None,
            "started_at": task.started_at,
            "finished_at": task.finished_at,
            "extra": None,
        }

    def get_output(self, task_id: str, *, tail: int | None = None) -> str | None:
        task = self._tasks.get(task_id)
        if task is None:
            return None
        self._output_read.add(task_id)
        lines = task.output_lines if tail is None else task.output_lines[-max(tail, 0) :]
        return "\n".join(lines)

    def drain_completed(self) -> list[dict[str, object]]:
        drained: list[dict[str, object]] = []
        for task_id in self._completed_queue:
            if task_id in self._output_read:
                continue
            status = self.get_status(task_id)
            if status is not None:
                drained.append({"task_id": task_id, **status})
            self._output_read.add(task_id)
        self._completed_queue.clear()
        self._completion_event.clear()
        return drained

    async def wait_for_completion(self, *, timeout: float | None = None) -> bool:
        if self._completed_queue:
            return True
        try:
            await asyncio.wait_for(self._completion_event.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            return False
        return bool(self._completed_queue)

    def has_running(self) -> bool:
        return any(task.status is BgTaskStatus.RUNNING for task in self._tasks.values())

    def list_tasks(self) -> list[dict[str, object]]:
        return [status for task_id in self._tasks if (status := self.get_status(task_id))]

    def _next_task_id(self) -> str:
        self._counter += 1
        while True:
            task_id = f"BG{self._counter:02d}"
            if task_id not in self._tasks:
                return task_id
            self._counter += 1

    async def stop(self, task_id: str) -> str:
        task = self._tasks.get(task_id)
        if task is None:
            return f"Task '{task_id}' not found"
        if task.status is not BgTaskStatus.RUNNING:
            return f"Task '{task_id}' is already {task.status.value}"
        if task._process is not None:
            task._process.terminate()
            try:
                await asyncio.wait_for(task._process.wait(), timeout=5.0)
            except asyncio.TimeoutError:
                task._process.kill()
                await task._process.wait()
        if task._reader_task is not None:
            try:
                await task._reader_task
            except Exception:
                logger.exception(
                    "Failed while awaiting background reader task %s",
                    task_id,
                )
        self._close_process_transport(task._process)
        task.status = BgTaskStatus.DONE
        task.finished_at = time.time()
        task.finished_monotonic = time.monotonic()
        self._mark_completed(task)
        return f"Task '{task_id}' stopped"

    def stop_all(self) -> None:
        for task in self._tasks.values():
            if task.status is not BgTaskStatus.RUNNING:
                continue
            if task._process is not None:
                try:
                    task._process.kill()
                except ProcessLookupError:
                    pass
                except Exception:
                    logger.exception("Failed to kill background task %s", task.id)
            if task._reader_task is not None:
                task._reader_task.cancel()
            self._close_process_transport(task._process)
            task._process = None
            task._reader_task = None
            task.status = BgTaskStatus.DONE
            task.finished_at = time.time()
            task.finished_monotonic = time.monotonic()
            self._mark_completed(task)

    @staticmethod
    def _close_process_transport(process: asyncio.subprocess.Process | None) -> None:
        if process is None:
            return
        transport = getattr(process, "_transport", None)
        if transport is None:
            return
        try:
            transport.close()
        except Exception:
            logger.exception("Failed to close background process transport")
