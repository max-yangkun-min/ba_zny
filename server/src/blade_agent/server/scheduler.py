"""Scheduled task runner service."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from typing import Any

from blade_agent.host import Engine
from blade_agent.host.tool_approval import AutoApproveToolApproval

from .scheduled_tasks import (
    ScheduledTask,
    ScheduledTaskRun,
    ScheduledTaskRunNotFound,
    ScheduledTaskStore,
)
from .session_guards import reap_runaway_sessions, record_sandbox_session, validate_creation_limits

logger = logging.getLogger(__name__)

TICK_SECONDS = 60.0


class SchedulerService:
    """Polls due scheduled tasks and starts unattended engine runs."""

    def __init__(
        self,
        *,
        store: ScheduledTaskStore,
        engine: Engine,
        tick_seconds: float = TICK_SECONDS,
    ) -> None:
        self._store = store
        self._engine = engine
        self._tick_seconds = tick_seconds
        self._stop_event = asyncio.Event()
        self._run_tasks: set[asyncio.Task[None]] = set()

    async def run(self) -> None:
        try:
            self._store.mark_running_interrupted(_now())
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("scheduler startup cleanup failed")
        while not self._stop_event.is_set():
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("scheduled task tick failed")
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=self._tick_seconds)
            except TimeoutError:
                pass

    def stop(self) -> None:
        self._stop_event.set()

    async def shutdown(self) -> None:
        self.stop()
        tasks = list(self._run_tasks)
        if not tasks:
            return
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def wait_for_runs(self) -> None:
        if not self._run_tasks:
            return
        await asyncio.gather(*list(self._run_tasks), return_exceptions=True)

    async def tick(self, now: datetime | None = None) -> None:
        current = now or _now()
        await reap_runaway_sessions(self._engine, now=current)
        for candidate in self._store.list_due(current):
            try:
                claimed = self._store.claim_due(candidate.id, current)
                if claimed is not None:
                    await self._start_claimed(claimed, current)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("scheduled task %s failed to start", candidate.id)
                continue

    async def _start_claimed(self, task: ScheduledTask, triggered_at: datetime) -> None:
        if self._store.has_running_run(task.id):
            self._store.create_run(
                task.id,
                task.user_id,
                status="skipped",
                error="previous run is still running",
                triggered_at=triggered_at,
                finished_at=triggered_at,
            )
            return

        run: ScheduledTaskRun | None = None
        try:
            validate_creation_limits(
                self._engine,
                task.user_id,
                parent_session_id=None,
                runtime_type="sandbox",
                now=triggered_at,
            )
            session_id = await asyncio.to_thread(
                self._engine.create_session,
                intent=task.prompt,
                user_id=task.user_id,
                model=task.model,
            )
            # Persist classification before publishing a running row; a
            # metadata failure must not strand an unfinalizable run.
            record_sandbox_session(self._engine, session_id, None, 0)
            run = self._store.create_run(
                task.id,
                task.user_id,
                session_id=session_id,
                triggered_at=triggered_at,
            )
        except Exception as exc:
            logger.exception("failed to create scheduled task run for task %s", task.id)
            self._store.create_run(
                task.id,
                task.user_id,
                status="failed",
                error=str(exc),
                triggered_at=triggered_at,
                finished_at=_now(),
            )
            return

        run_task = asyncio.create_task(
            self._run_chat(task, run),
            name=f"scheduled-task:{task.id}:{run.id}",
        )
        self._run_tasks.add(run_task)
        run_task.add_done_callback(self._run_tasks.discard)

    async def _run_chat(self, task: ScheduledTask, run: ScheduledTaskRun) -> None:
        try:
            result = await self._engine.chat(
                run.session_id,
                task.prompt,
                start_reason="background",
                event_handler=None,
                tool_approval_override=(
                    AutoApproveToolApproval() if task.skip_confirmations else None
                ),
            )
        except asyncio.CancelledError:
            self._safe_finish_run(
                task,
                run,
                status="interrupted",
                error="scheduler stopped",
            )
            raise
        except Exception as exc:
            logger.exception("scheduled task run failed: task=%s run=%s", task.id, run.id)
            self._safe_finish_run(
                task,
                run,
                status="failed",
                error=str(exc),
            )
        else:
            status = getattr(result, "status", None)
            if status == "completed":
                self._safe_finish_run(task, run, status="completed")
                return

            self._safe_finish_run(
                task,
                run,
                status="failed",
                error=_chat_result_error(result),
            )

    def _safe_finish_run(
        self,
        task: ScheduledTask,
        run: ScheduledTaskRun,
        *,
        status: str,
        error: str | None = None,
    ) -> None:
        try:
            self._store.finish_run(task.user_id, run.id, status=status, error=error)
        except ScheduledTaskRunNotFound:
            logger.info(
                "scheduled task run row gone before finalize (task deleted?): "
                "task=%s run=%s status=%s",
                task.id,
                run.id,
                status,
            )


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _chat_result_error(result: Any) -> str:
    status = str(getattr(result, "status", "unknown"))
    finish_reason = str(getattr(result, "finish_reason", "") or "")
    pause_tool = getattr(result, "pause_tool", None)

    if status == "paused":
        if isinstance(pause_tool, dict):
            tool_name = pause_tool.get("name")
            if tool_name:
                return f"paused: tool approval required for {tool_name}"
        if finish_reason:
            return f"paused: {finish_reason}"
        return "paused: tool approval required"

    output = str(getattr(result, "output", "") or "").strip()
    parts = [f"chat ended with status {status!r}"]
    if finish_reason:
        parts.append(f"finish_reason={finish_reason!r}")
    if output:
        parts.append(f"output={output[:200]!r}")
    return "; ".join(parts)
