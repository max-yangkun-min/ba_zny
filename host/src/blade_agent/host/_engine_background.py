"""Background task facade over the Go control-file service."""
from __future__ import annotations

from typing import Any

from ._async_io import run_sync_cancellation_safe


class EngineBackgroundMixin:
    def _background_control_for_session(self, session_id: str):
        # Capture ownership while assembling the runtime: group deletion may
        # remove the session row before its runtime performs teardown.
        session = self._session_manager.index.get(session_id)
        if session is None or not session.user_id:
            raise ValueError("Session not found")
        user_id = session.user_id

        async def control(operation: str, payload: dict[str, Any]) -> dict[str, Any]:
            return await self.runner.background(operation, {
                **payload, "session_id": session_id, "user_id": user_id,
            })

        return control

    async def _background_request(self, session_id: str, operation: str, **payload):
        control = await run_sync_cancellation_safe(self._background_control_for_session, session_id)
        return await control(operation, payload)

    async def list_background_tasks(
        self, session_id: str, *, debug: bool = False,
    ) -> list[dict[str, Any]]:
        result = await self._background_request(session_id, "list", debug=debug)
        return result.get("tasks", [])

    async def get_background_task_output(
        self, session_id: str, task_id: str, *, tail: int = 100, debug: bool = False,
    ) -> dict[str, Any] | None:
        result = await self._background_request(session_id, "detail", task_id=task_id.strip(), tail=tail, debug=debug)
        return result.get("task")

    async def stop_background_task(
        self, session_id: str, task_id: str, *, debug: bool = False,
    ) -> dict[str, Any] | None:
        result = await self._background_request(session_id, "stop", task_id=task_id.strip(), reason="user_stop", debug=debug)
        return None if result.get("reason") == "not_found" else result

    async def stop_all_background_tasks(self, session_id: str) -> None:
        await self._background_request(session_id, "stop-all", reason="session_teardown")
