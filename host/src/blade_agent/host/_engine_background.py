"""Background task helpers for Engine."""

from __future__ import annotations

import asyncio
from typing import Any

from blade_agent.core.protocols.execution import BackgroundTaskManager


class EngineBackgroundMixin:
    def _get_bg_manager(self, session_id: str) -> BackgroundTaskManager | None:
        return self._execution_runtime.background_manager_for_session(session_id)

    def _build_background_task_drainer(self):
        def _get_drainer(session_id: str):
            manager = self._get_bg_manager(session_id)
            if manager is None:
                return None
            return manager.drain_completed

        return _get_drainer

    def list_background_tasks(
        self,
        session_id: str,
        *,
        debug: bool = False,
    ) -> list[dict[str, Any]]:
        manager = self._get_bg_manager(session_id)
        if manager is None:
            return []
        return [
            self._public_background_task(session_id, dict(task), debug=debug)
            for task in manager.list_tasks()
        ]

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
        status = manager.get_status(task_id)
        if status is None:
            return {"id": task_id, "command": command, "description": description or ""}
        return self._public_background_task(session_id, dict(status), debug=debug)

    def get_background_task_output(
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
        internal_id = self._resolve_background_task_id(session_id, task_id)
        if internal_id is None:
            return None
        status = manager.get_status(internal_id)
        if status is None:
            return None
        output = manager.get_output(internal_id, tail=tail)
        public = self._public_background_task(session_id, dict(status), debug=debug)
        lines = [] if output is None else output.splitlines()
        public["output"] = output
        public["lines"] = lines
        public["recent_output"] = lines
        public["tail"] = tail
        return public

    def _resolve_background_task_id(self, session_id: str, task_id: str) -> str | None:
        manager = self._get_bg_manager(session_id)
        if manager is None:
            return None
        value = task_id.strip()
        if not value:
            return None
        if manager.get_status(value) is not None:
            return value
        return None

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
            "status": status.get("status"),
            "legacy_status": status.get("legacy_status"),
            "pid": status.get("pid"),
            "pgid": status.get("pgid"),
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
                    "command": status.get("command"),
                    "log_path": status.get("log_path"),
                    "heartbeat_at": status.get("heartbeat_at"),
                    "extra": status.get("extra"),
                }
            )
        return {
            key: value
            for key, value in public.items()
            if value is not None or key in {"pid", "pgid", "exit_code", "finished_at"}
        }

    async def stop_background_task(
        self,
        session_id: str,
        task_id: str,
        *,
        debug: bool = False,
    ) -> dict[str, Any] | None:
        manager = self._get_bg_manager(session_id)
        if manager is None:
            return None
        internal_id = self._resolve_background_task_id(session_id, task_id)
        if internal_id is None:
            return None
        task = manager.get_status(internal_id)
        if task is None:
            return None
        message = await manager.stop(internal_id)
        status = manager.get_status(internal_id)
        return {
            "message": message,
            "task": (
                self._public_background_task(session_id, dict(status), debug=debug)
                if status is not None
                else None
            ),
        }

    async def stop_all_background_tasks(self, session_id: str) -> None:
        """Stop every background command owned by one session."""
        manager = self._get_bg_manager(session_id)
        if manager is None:
            return
        task_ids = [
            str(task.get("id") or task.get("task_id") or "").strip()
            for task in manager.list_tasks()
        ]
        await asyncio.gather(
            *(manager.stop(task_id) for task_id in task_ids if task_id),
        )
