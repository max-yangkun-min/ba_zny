"""Scheduled task runner service."""

from __future__ import annotations

import asyncio
import json
import logging
import shlex
from datetime import datetime, timezone
from typing import Any

from blade_agent.host import Engine
from blade_agent.host.llm.errors import safe_error_summary

from .runner_business import new_ticket, settle_owned_run
from .scheduled_tasks import (
    ScheduledTask,
    ScheduledTaskRun,
    ScheduledTaskStore,
)
from .session_guards import record_sandbox_session, validate_creation_limits
from .scheduled_task_binding import execution_binding

logger = logging.getLogger(__name__)

TICK_SECONDS = 60.0
SCRIPT_OUTPUT_BYTES = 100 * 1024  # Same retained-output budget as Bash.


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
        # Registered runs belong to terminal-gated runner recovery. A row
        # without a waiter may still be between creation and registration;
        # absence of ownership evidence is not proof that its worker died.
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
        for candidate in await asyncio.to_thread(self._store.list_due, current):
            try:
                claimed = await asyncio.to_thread(self._store.claim_due, candidate.id, current)
                if claimed is not None:
                    await self._start_claimed(claimed, current)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("scheduled task %s failed to start", candidate.id)
                continue

    async def _start_claimed(self, task: ScheduledTask, triggered_at: datetime) -> None:
        run = await asyncio.to_thread(self._store.create_run, task.id, task.user_id, triggered_at=triggered_at)
        running = asyncio.create_task(self._execute(task, run), name=f"scheduled-task:{task.id}:{run.id}")
        self._run_tasks.add(running)
        running.add_done_callback(self._run_tasks.discard)

    async def _execute(self, task: ScheduledTask, run: ScheduledTaskRun) -> None:
        provider = None
        chat_started = False
        output, exit_code, script_error = "", None, None
        try:
            if task.script is not None:
                try:
                    provider = await asyncio.to_thread(self._engine._build_sandbox_service_provider, task.user_id)
                    # Execute the saved content as Bash, not the outer BSS shell.
                    result = await provider.execute_command(
                        _script_command(task.script or ""), cwd=task.workdir, timeout=120,
                    )
                    encoded = result.output.encode("utf-8", errors="replace")
                    output = encoded[:SCRIPT_OUTPUT_BYTES].decode("utf-8", errors="replace")
                    if len(encoded) > SCRIPT_OUTPUT_BYTES:
                        output += "\n... (truncated)"
                    exit_code = result.exit_code
                    if result.timed_out:
                        script_error = "脚本执行超时"
                    elif exit_code is None:
                        script_error = "未取得脚本退出码"
                except Exception as exc:
                    script_error = str(exc)
                finally:
                    if provider is not None:
                        try:
                            await provider.disconnect()
                        except Exception:
                            logger.exception("scheduled script provider disconnect failed")
                await asyncio.to_thread(self._store.record_script, task.user_id, run.id,
                                        output=output, exit_code=exit_code, error=script_error)
                if exit_code == 0 and script_error is None:
                    await asyncio.to_thread(self._store.finish_run, task.user_id, run.id, status="completed")
                    return
            note = {"task_id": task.id, "title": task.title, "run_id": run.id,
                    "exit_code": exit_code, "script_error": script_error, "script_output": output}

            def create_execution() -> str:
                validate_creation_limits(self._engine, task.user_id, parent_session_id=None)
                kwargs = execution_binding(self._engine, task.id, json.loads(task.binding_json or "{}"))

                def bind(session_id: str, _workspace: Any) -> None:
                    record_sandbox_session(self._engine, session_id, None, 0)

                return self._engine.create_session(
                    intent=task.title, user_id=task.user_id, workspace_path=task.workdir,
                    pre_workspace_hook=bind, defer_solution_init=True, scheduled_task=note,
                    model=task.model, skip_confirmations=task.skip_confirmations, **kwargs,
                )

            session_id = await asyncio.to_thread(create_execution)
            await asyncio.to_thread(self._store.bind_session, task.user_id, run.id, session_id)
            await self._engine.run_deferred_solution_init(session_id)
            bound = await asyncio.to_thread(self._store.get_run, task.user_id, run.id)
            assert bound is not None and bound.session_id == session_id
            chat_started = True
            await self._run_chat(task, bound)
        except asyncio.CancelledError:
            if not chat_started:
                await asyncio.to_thread(self._store.finish_run, task.user_id, run.id,
                                        status="interrupted", error="scheduler stopped")
            raise
        except Exception as exc:
            logger.exception("scheduled execution failed: task=%s", task.id)
            if not chat_started:
                await asyncio.to_thread(self._store.finish_run, task.user_id, run.id,
                                        status="failed", error=str(exc))

    async def _run_chat(self, task: ScheduledTask, run: ScheduledTaskRun) -> None:
        assert run.session_id is not None, "scheduled run must be bound before dispatch"
        ticket = new_ticket(run.session_id)
        owner = f"scheduler:{run.id}"
        status, error = "failed", None
        try:
            result = await self._engine.chat(
                run.session_id, task.prompt, start_reason="background",
                event_handler=None, run_owner=owner, run_id=ticket.run_id,
            )
            error = _chat_result_error(result) if result.status != "completed" else None
            status = "completed" if error is None else "failed"
        except asyncio.CancelledError:
            status, error = "interrupted", "scheduler stopped"
            raise
        except Exception as exc:
            logger.exception("scheduled task run failed: task=%s run=%s", task.id, run.id)
            error = safe_error_summary(str(exc)) or "定时任务对话执行失败"
        finally:
            await settle_owned_run(
                self._engine, ticket, owner,
                lambda conn, _owner, _ticket, status=status, error=error: self._store.finish_run_in_transaction(
                    conn, task.user_id, run.id, status=status, error=error,
                ),
            )


def _script_command(script: str) -> str:
    # Limit output in the sandbox before BSS buffers it. Keep draining so the
    # script does not see SIGPIPE, and preserve its own status with PIPESTATUS.
    wrapper = ('bash -c "$1" 2>&1 | { head -c ' + str(SCRIPT_OUTPUT_BYTES + 1)
               + '; cat >/dev/null; }; exit "${PIPESTATUS[0]}"')
    return "bash -c " + shlex.quote(wrapper) + " scheduled-task " + shlex.quote(script) + " 2>&1"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _chat_result_error(result: Any) -> str:
    status = str(getattr(result, "status", "unknown"))
    finish_reason = safe_error_summary(getattr(result, "finish_reason", ""))
    error = safe_error_summary(getattr(result, "error", None))
    pause_tool = getattr(result, "pause_tool", None)

    if status == "paused":
        if isinstance(pause_tool, dict):
            tool_name = pause_tool.get("name")
            if tool_name:
                return f"paused: tool approval required for {tool_name}"
        if finish_reason:
            return f"paused: {finish_reason}"
        return "paused: tool approval required"

    output = safe_error_summary(getattr(result, "output", ""))
    parts = [f"chat ended with status {status!r}"]
    if finish_reason:
        parts.append(f"finish_reason={finish_reason!r}")
    if error:
        parts.append(f"error={error}")
    elif output:
        parts.append(f"output={output!r}")
    return "; ".join(parts)
