"""Replay helpers for Engine."""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler

from .orchestrator.replay import (
    build_initial_replay_state,
    get_next_replay_slice,
    is_same_intent,
    is_same_replay_input,
    mark_autonomous,
    run_replay_slice,
    update_replay_speed,
)

log = logging.getLogger(__name__)


class EngineReplayMixin:
    def create_replay_session(
        self,
        source_session_id: str,
        *,
        user_id: str | None = None,
        speed: int = 5,
    ) -> str:
        source = self.get_session(source_session_id)
        if source is None:
            raise ValueError(f"Session '{source_session_id}' not found")
        replay_state = build_initial_replay_state(
            self._session_manager,
            source_session_id,
            speed=speed,
        )
        solution_input = self.get_session_solution_snapshot(source_session_id)
        session_id = self.create_session(
            intent=source.intent or "回放模式",
            user_id=user_id,
            solution_input=solution_input,
            biz_role_id=getattr(source, "biz_role_id", None),

            chat_group_id=getattr(source, "chat_group_id", None),
        )
        self._session_manager.update_replay_state(session_id, replay_state)
        return session_id

    def update_replay_session(
        self,
        session_id: str,
        *,
        speed: int | None = None,
        status: str | None = None,
        reason: str = "manual",
    ) -> dict[str, object] | None:
        if self.get_session(session_id) is None:
            raise ValueError(f"Session '{session_id}' not found")

        def merge(latest: dict[str, object]) -> dict[str, object] | None:
            if not latest:
                return None
            state = latest
            if speed is not None:
                state = update_replay_speed(state, speed)
            if status == "autonomous":
                state = mark_autonomous(state, reason=reason)
            return state

        return self._session_manager.merge_replay_state(session_id, merge)

    def get_replay_mismatch_payload(
        self,
        session_id: str,
        user_text: str,
        *,
        user_message: Any | None = None,
    ) -> dict[str, object] | None:
        session = self.get_session(session_id)
        replay_state = dict(session.replay_state or {}) if session is not None else {}
        if replay_state.get("status") != "replay":
            return None
        replay_slice = get_next_replay_slice(self._session_manager, replay_state)
        if replay_slice is None:
            return None
        source_message = replay_slice.source_user_entry.get("message")
        expected_content = (
            source_message.get("content", "")
            if isinstance(source_message, dict)
            else ""
        )
        expected = replay_slice.source_user_text
        is_same = (
            is_same_replay_input(user_message, expected_content)
            if user_message is not None
            else is_same_intent(user_text, expected)
        )
        if is_same:
            return None
        return {
            "session_id": session_id,
            "expected_message": expected,
            "actual_message": user_text,
        }

    async def run_replay_turn(self, session_id: str, user_message: Any, *, event_handler: EventHandler | None = None) -> dict[str, object] | None:
        operation = asyncio.create_task(self.runner.maintain_session(session_id, "replay", {"message": user_message}))
        try:
            result = await asyncio.shield(operation)
        except asyncio.CancelledError:
            try:
                while not operation.done():
                    stopped = await self.runner.maintain_session(session_id, "replay-stop", {})
                    if stopped.get("stopped"):
                        break
                    await asyncio.wait({operation}, timeout=.025)
            except Exception:
                log.warning("replay stop could not be confirmed: session=%s", session_id, exc_info=True)
            result = await asyncio.shield(operation)
        if result.get("interrupted"):
            return {"_interrupted": True}
        return result.get("replay_state")

    async def _run_replay_owned(
        self,
        session_id: str,
        user_message: Any,
        *,
        event_handler: EventHandler | None = None,
        input_metadata: dict[str, Any] | None = None,
    ) -> dict[str, object] | None:
        session = self.get_session(session_id)
        replay_state = dict(session.replay_state or {}) if session is not None else {}
        if replay_state.get("status") != "replay":
            return None
        async def workspace_files(host_root: Path, runtime_root: str, paths: list[str]) -> set[str]:
            runtime = self._execution_runtime
            runtime_for_session = getattr(runtime, "runtime_for_session", None)
            if callable(runtime_for_session):
                runtime = await asyncio.to_thread(runtime_for_session, session_id)
            return await runtime.sandbox.workspace_files(
                host_root=host_root, runtime_root=runtime_root, paths=paths
            )

        return await run_replay_slice(
            session_manager=self._session_manager,
            tool_registry=self._tool_registry,
            session_id=session_id,
            user_message=user_message,
            replay_state=replay_state,
            event_handler=event_handler,
            input_metadata=input_metadata,
            workspace_files=workspace_files,
            workspace_context=await asyncio.to_thread(self._workspace_context_for_session, session_id),
        )
