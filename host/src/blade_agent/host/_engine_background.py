"""Background task helpers for Engine."""

from __future__ import annotations

from typing import Any

from blade_agent.core.protocols.execution import BackgroundTaskManager
from ._async_io import run_sync_cancellation_safe


class EngineBackgroundMixin:
    def _background_wake_prompt(self, tasks: list[dict[str, Any]]) -> str:
        """Text for the run that a background completion wakes up.

        Built from the same `take_agent_notifications()` list the agent loop
        uses, and paired with `mark_notified`. Previously this path composed its
        own message without touching the delivery markers, so the loop then
        picked the same task up again and appended a second notification for one
        completion.
        """
        lines = ["<system-notification>", "以下后台任务已结束："]
        for task in tasks:
            task_id = str(task.get("id") or task.get("task_id") or "").strip() or "unknown"
            status = str(task.get("status") or "").strip() or "done"
            reason = str(task.get("failure_reason") or "").strip()
            exit_code = task.get("exit_code")
            summary = (
                str(task.get("description") or "").strip()
                or str(task.get("command") or "").strip()
                or task_id
            )
            detail = status if not reason else f"{status}: {reason}"
            if exit_code is not None:
                detail = f"{detail}，退出码 {exit_code}"
            line = f"- {task_id}: {summary}（{detail}）"
            log_path = str(task.get("log_path") or "").strip()
            if log_path:
                line = f"{line} 日志: {log_path}"
            lines.append(line)
        lines.append("</system-notification>")
        return "\n".join(lines)

    def _get_bg_manager(self, session_id: str) -> BackgroundTaskManager | None:
        return self._execution_runtime.background_manager_for_session(session_id)

    def _build_background_task_drainer(self):
        """Return a factory of (take, confirm, wait) bound to one session.

        Two callables rather than one: taking must not consume, or a crash
        between "the agent was told" and "we wrote it down" silently eats the
        notification.
        """

        def _get_drainer(session_id: str):
            manager = self._get_bg_manager(session_id)
            if manager is None:
                return None
            return (
                manager.take_agent_notifications,
                manager.mark_notified,
                manager.wait_for_completion,
            )

        return _get_drainer

    async def list_background_tasks(
        self,
        session_id: str,
        *,
        debug: bool = False,
    ) -> list[dict[str, Any]]:
        """List a session's background tasks.

        Falls back to a read-only disk scan when no runtime is assembled, so a
        restarted server still shows tasks instead of an empty list.
        """
        manager = self._get_bg_manager(session_id)
        if manager is None:
            return [
                self._public_background_task(session_id, dict(task), debug=debug)
                for task in self._scan_background_tasks(session_id)
            ]
        return [
            self._public_background_task(session_id, dict(task), debug=debug)
            for task in await manager.list_tasks()
        ]

    def _scan_background_tasks(self, session_id: str) -> list[dict[str, Any]]:
        scanner = getattr(self._execution_runtime, "scan_background_tasks", None)
        if not callable(scanner):
            return []
        try:
            return scanner(session_id)
        except Exception:
            return []

    async def start_background_task(
        self,
        session_id: str,
        command: str,
        *,
        cwd: str | None = None,
        description: str | None = None,
        debug: bool = False,
    ) -> dict[str, Any] | None:
        manager = self._get_bg_manager(session_id)
        if manager is None:
            return None
        task_id = await manager.run(command, cwd=cwd, description=description)
        status = await manager.get_status(task_id)
        if status is None:
            return {"id": task_id, "command": command, "description": description or ""}
        return self._public_background_task(session_id, dict(status), debug=debug)

    async def get_background_task_output(
        self,
        session_id: str,
        task_id: str,
        *,
        tail: int = 100,
        debug: bool = False,
    ) -> dict[str, Any] | None:
        manager = self._get_bg_manager(session_id)
        if manager is None:
            return None
        internal_id = task_id.strip()
        if not internal_id:
            return None
        status = await manager.get_status(internal_id)
        if status is None:
            return None
        # Reading the log is deliberately stateless: it must never count as the
        # agent having been told the task finished.
        output = manager.get_output(internal_id, tail=tail)
        public = self._public_background_task(session_id, dict(status), debug=debug)
        lines = [] if output is None else output.splitlines()
        public["output"] = output
        public["lines"] = lines
        public["recent_output"] = lines
        public["tail"] = tail
        return public

    def _public_background_task(
        self,
        session_id: str,
        status: dict[str, Any],
        *,
        debug: bool = False,
    ) -> dict[str, Any]:
        internal_id = str(status.get("id") or status.get("task_id") or "").strip()
        recent_output = status.get("output_preview")
        if not isinstance(recent_output, list):
            recent_output = []
        public: dict[str, Any] = {
            "id": internal_id,
            "description": str(status.get("description") or ""),
            # REST is now the frontend's only source, so the normal projection
            # has to carry everything the UI renders — not just the debug view.
            "command": status.get("command"),
            "log_path": status.get("log_path"),
            # Real status passes through. Collapsing cancelled/lost into a
            # generic "done" is what made the UI lie about outcomes.
            "status": status.get("status"),
            "failure_reason": status.get("failure_reason"),
            "elapsed_seconds": status.get("elapsed_seconds"),
            "exit_code": status.get("exit_code"),
            "started_at": status.get("started_at"),
            "finished_at": status.get("finished_at"),
            "recent_output": recent_output,
            "output_lines_count": status.get("output_lines_count"),
        }
        if debug:
            public.update(
                {
                    "task_id": internal_id,
                    "owner": status.get("owner"),
                }
            )
        return {
            key: value
            for key, value in public.items()
            if value is not None or key in {"exit_code", "finished_at"}
        }

    async def stop_background_task(
        self,
        session_id: str,
        task_id: str,
        *,
        debug: bool = False,
    ) -> dict[str, Any] | None:
        """Stop one task and report exactly what was confirmed.

        `ok=False` is a real outcome, not an error to paper over: the previous
        implementation forced a terminal state on timeout and told everyone the
        task had stopped while the process was still running.
        """
        manager = self._get_bg_manager(session_id)
        if manager is None:
            return None
        internal_id = task_id.strip()
        if not internal_id:
            return None
        result = await manager.stop(internal_id)
        if result.get("reason") == "not_found":
            return None
        task = result.get("task")
        return {
            "ok": bool(result.get("ok")),
            "message": result.get("message"),
            "reason": result.get("reason"),
            "task": (
                self._public_background_task(session_id, dict(task), debug=debug)
                if isinstance(task, dict)
                else None
            ),
        }

    async def stop_all_background_tasks(self, session_id: str) -> None:
        """Stop every background command owned by one session."""
        # A cold recovery constructs the runtime and reads provider metadata.
        # Keep that work off-loop and retain callers until construction exits.
        manager = await run_sync_cancellation_safe(self._get_bg_manager, session_id)
        if manager is None:
            return
        await manager.stop_all()
