"""Background task manager using asyncio.subprocess.

Allows the agent to spawn long-running processes (e.g., dev servers) and
check their output on demand. Completed task results are injected into
the conversation before the agent loop stops.
"""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from enum import Enum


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
    finished_at: float | None = None
    _process: asyncio.subprocess.Process | None = field(default=None, repr=False)
    _reader_task: asyncio.Task | None = field(default=None, repr=False)


class BackgroundManager:
    """Manages background subprocesses for the agent."""

    def __init__(self, max_output_lines: int = 500) -> None:
        self._tasks: dict[str, BgTask] = {}
        self._counter: int = 0
        self._max_output_lines = max_output_lines
        self._completed_queue: list[str] = []  # task IDs with results to drain
        self._output_read: set[str] = set()  # task IDs whose output agent already read
        self._completion_event = asyncio.Event()

    async def run(
        self,
        command: str,
        description: str = "",
        task_id: str | None = None,
        cwd: str | None = None,
    ) -> str:
        """Start a background command. Returns task_id immediately."""
        self._counter += 1
        tid = task_id or f"bg-{self._counter}"

        process = await asyncio.create_subprocess_shell(
            command,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            cwd=cwd or None,
        )

        bg_task = BgTask(
            id=tid,
            command=command,
            description=description,
            status=BgTaskStatus.RUNNING,
            started_at=time.monotonic(),
            _process=process,
        )
        self._tasks[tid] = bg_task

        # Start async reader for output
        bg_task._reader_task = asyncio.create_task(self._read_output(bg_task))
        return tid

    async def _read_output(self, task: BgTask) -> None:
        """Read process output line by line in the background."""
        try:
            assert task._process and task._process.stdout
            while True:
                line = await task._process.stdout.readline()
                if not line:
                    break
                decoded = line.decode("utf-8", errors="replace").rstrip("\n")
                if len(task.output_lines) < self._max_output_lines:
                    task.output_lines.append(decoded)
                elif len(task.output_lines) == self._max_output_lines:
                    task.output_lines.append("... (output truncated)")

            await task._process.wait()
            task.exit_code = task._process.returncode
            task.status = (
                BgTaskStatus.DONE if task.exit_code == 0 else BgTaskStatus.FAILED
            )
            task.finished_at = time.monotonic()
            self._mark_completed(task)
        except Exception as e:
            task.status = BgTaskStatus.FAILED
            task.output_lines.append(f"[ERROR] {e}")
            task.finished_at = time.monotonic()
            self._mark_completed(task)

    def _mark_completed(self, task: BgTask) -> None:
        """Record a finished task and wake any waiter. Idempotent per task."""
        if task.id not in self._completed_queue:
            self._completed_queue.append(task.id)
        self._completion_event.set()

    def get_status(self, task_id: str) -> dict | None:
        """Get status summary for a task."""
        task = self._tasks.get(task_id)
        if not task:
            return None
        elapsed = (task.finished_at or time.monotonic()) - task.started_at
        return {
            "id": task.id,
            "command": task.command,
            "description": task.description,
            "status": task.status.value,
            "exit_code": task.exit_code,
            "elapsed_seconds": round(elapsed, 1),
            "output_lines_count": len(task.output_lines),
            "output_preview": task.output_lines[-5:],
        }

    def get_output(self, task_id: str, tail: int = 50) -> str | None:
        """Get recent output from a task (even while still running).

        Marks the task as "read" so drain_completed() skips it -- the agent
        already consumed the output via this tool call.
        """
        task = self._tasks.get(task_id)
        if not task:
            return None
        self._output_read.add(task_id)
        lines = task.output_lines[-tail:] if tail > 0 else task.output_lines
        return "\n".join(lines)

    def list_tasks(self) -> list[dict]:
        """List all background tasks with their statuses."""
        return [s for tid in self._tasks if (s := self.get_status(tid))]

    def drain_completed(self) -> list[dict]:
        """Return and clear all newly completed task results.

        Called by the agent loop before stopping to inject results.
        Skips tasks whose output the agent already read via bg_output.
        """
        results = []
        for tid in self._completed_queue:
            if tid in self._output_read:
                continue  # agent already consumed output via bg_output tool
            task = self._tasks.get(tid)
            if not task:
                continue
            elapsed = (task.finished_at or time.monotonic()) - task.started_at
            # Limit output to last 30 lines for injection
            output = "\n".join(task.output_lines[-30:])
            results.append(
                {
                    "task_id": task.id,
                    "command": task.command,
                    "status": task.status.value,
                    "exit_code": task.exit_code,
                    "elapsed_seconds": round(elapsed, 1),
                    "output_tail": output,
                }
            )
        self._completed_queue.clear()
        return results

    def reset_tracking(self) -> None:
        """Clear tracking state without stopping processes.

        Used on conversation resume: processes keep running, but the
        completed-queue and output-read markers are reset so the agent
        can re-discover them on the new conversation branch.
        """
        self._completed_queue.clear()
        self._output_read.clear()

    def has_running(self) -> bool:
        """Check if any tasks are still running."""
        return any(t.status == BgTaskStatus.RUNNING for t in self._tasks.values())

    async def wait_for_completion(self, timeout: float | None = None) -> bool:
        """Wait until at least one running task completes or timeout expires.

        Race-safe: clears the event first, then checks if completions already
        arrived between the caller's drain and this call.
        """
        self._completion_event.clear()

        # Check if a completion already landed after the caller's drain
        if self._completed_queue:
            return True
        if not self.has_running():
            return True

        try:
            if timeout is None:
                await self._completion_event.wait()
            else:
                await asyncio.wait_for(self._completion_event.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            return False

        return True

    async def stop(self, task_id: str) -> str:
        """Stop a running background task."""
        task = self._tasks.get(task_id)
        if not task:
            return f"Task '{task_id}' not found"
        if task.status != BgTaskStatus.RUNNING:
            return f"Task '{task_id}' is already {task.status.value}"
        if task._process:
            task._process.terminate()
            try:
                await asyncio.wait_for(task._process.wait(), timeout=5.0)
            except asyncio.TimeoutError:
                task._process.kill()
        task.status = BgTaskStatus.DONE
        task.finished_at = time.monotonic()
        self._mark_completed(task)
        return f"Task '{task_id}' stopped"

    async def stop_all(self) -> None:
        """Stop all running background tasks."""
        for tid in list(self._tasks):
            if self._tasks[tid].status == BgTaskStatus.RUNNING:
                await self.stop(tid)
