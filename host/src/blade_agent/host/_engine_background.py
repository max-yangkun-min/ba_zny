"""Background task helpers for Engine."""

from __future__ import annotations

from typing import Any

from blade_agent.core.protocols.execution import BackgroundTaskManager

from .execution.bg_handles import BackgroundTaskHandleStore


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
        self._ensure_background_task_handles(session_id, manager)
        return [
            self._public_background_task(session_id, dict(task), debug=debug)
            for task in manager.list_tasks()
        ]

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

    def _background_handle_store(self, session_id: str) -> BackgroundTaskHandleStore:
        return BackgroundTaskHandleStore(self._session_manager.bg_tasks_dir(session_id))

    def _ensure_background_task_handle(
        self,
        session_id: str,
        task_id: str,
        description: str,
    ) -> str:
        entry = self._background_handle_store(session_id).ensure(
            task_id,
            description=description,
        )
        return entry.handle

    def _resolve_background_task_id(self, session_id: str, handle_or_task_id: str) -> str | None:
        manager = self._get_bg_manager(session_id)
        if manager is None:
            return None
        value = handle_or_task_id.strip()
        if not value:
            return None
        self._ensure_background_task_handles(session_id, manager)
        resolved = self._background_handle_store(session_id).resolve(value)
        if resolved is not None:
            return resolved
        if manager.get_status(value) is not None:
            status = manager.get_status(value) or {}
            self._background_handle_store(session_id).ensure(
                value,
                description=str(status.get("description") or ""),
            )
            return value
        return None

    def _ensure_background_task_handles(
        self,
        session_id: str,
        manager: BackgroundTaskManager,
    ) -> None:
        store = self._background_handle_store(session_id)
        for task in manager.list_tasks():
            internal_id = str(task.get("id") or task.get("task_id") or "").strip()
            if not internal_id:
                continue
            store.ensure(
                internal_id,
                description=str(task.get("description") or ""),
            )

    def _public_background_task(
        self,
        session_id: str,
        status: dict[str, Any],
        *,
        debug: bool = False,
    ) -> dict[str, Any]:
        internal_id = str(status.get("id") or status.get("task_id") or "").strip()
        handle_entry = (
            self._background_handle_store(session_id).ensure(
                internal_id,
                description=str(status.get("description") or ""),
            )
            if internal_id
            else None
        )
        recent_output = status.get("output_preview")
        if not isinstance(recent_output, list):
            recent_output = []
        public: dict[str, Any] = {
            "handle": handle_entry.handle if handle_entry is not None else "",
            "id": handle_entry.handle if handle_entry is not None else "",
            "description": (
                handle_entry.description
                if handle_entry is not None and handle_entry.description
                else str(status.get("description") or "")
            ),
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
                    "internal_id": internal_id,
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
