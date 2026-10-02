"""Business chat preparation and Go runner dispatch (including answers)."""
from __future__ import annotations

import asyncio
import uuid
from dataclasses import asdict, is_dataclass
from typing import Any

from blade_agent.core.events import emit
from ._async_io import run_async_cancellation_safe
from ._engine_helpers import extract_message_text
from .runner_port import RunResult, RunTicket, RunnerRequest, UNSET, RunAcceptedError, RunObservationError, RunRejectedError
from .sessions import is_daemon_backed


class ForkResumeMixin:
    async def _chat(
        self, session_id: str, message: Any, *, model_override: str | None = None,
        thinking_override: bool | None = None, reasoning_level_override: str | None = None,
        branch_tip: str | None = None, event_handler: Any = None,
        input_command_id: str | None = None,
        display_message: Any | None = None, client_request_id: str | None = None,
        askuser_answer: dict[str, Any] | None = None, registry_token: str | None = None,
        tool_approval_override: Any = None, headless: bool = False,
        output_schema: dict[str, Any] | None = None, submit_result_validator: Any = None,
        compaction_ratio: float | None = None, start_reason: str = "user",
        app_runtime_note: str | None = None, room_note: str | None = None,
        kb_note: Any = None, topic_asset_refs: Any = UNSET, topic_asset_note: Any = UNSET,
        mode_override: str | None = None, whatif: dict[str, Any] | None = None,
        runtime_env: dict[str, str] | None = None, run_owner: str | None = None,
        run_id: str | None = None, run_timeout: float | None = None,
    ) -> RunResult:
        # Capacity belongs to the runner lease, not to this observer's lifetime.
        await asyncio.to_thread(self.ensure_daemon_session_path, session_id)
        session = await asyncio.to_thread(self._get_existing_modern_session, session_id)
        index = getattr(self, "_session_runtime_index", None)
        binding = await asyncio.to_thread(index.get, session_id) if index else None
        if binding is not None and binding.runtime_type == "native":
            raise ValueError("原生智能体请使用原生会话入口")
        if topic_asset_refs is not UNSET and topic_asset_refs and binding is not None and binding.runtime_type != "sandbox":
            raise ValueError("主题资产引用仅支持沙盒会话")
        if binding is None or not is_daemon_backed(binding.runtime_type):
            await self.ensure_user_home_async(session.user_id)
        session_model = getattr(session, "model", None)
        if model_override is None and isinstance(session_model, str) and session_model.strip():
            resolved_model = await self.resolve_session_model(session_model, session.user_id)
            if resolved_model != session_model:
                await asyncio.to_thread(self.update_session_model, session_id, resolved_model)
                model_override = resolved_model
                emit(event_handler, "session:updated", session_id, model=resolved_model)
        data: dict[str, Any] = {"message": message, "headless": headless, "start_reason": start_reason}
        optional = {
            "mode_override": mode_override, "whatif": whatif, "command_id": input_command_id,
            "model_override": model_override, "thinking_override": thinking_override,
            "reasoning_level_override": reasoning_level_override, "branch_tip": branch_tip,
            "display_message": display_message, "client_request_id": client_request_id,
            "output_schema": output_schema, "compaction_ratio": compaction_ratio,
            "app_runtime_note": app_runtime_note, "room_note": room_note, "kb_note": kb_note,
        }
        for name, value in optional.items():
            if value is not None:
                data[name] = asdict(value) if is_dataclass(value) and not isinstance(value, type) else value
        for name, value in (("topic_asset_refs", topic_asset_refs), ("topic_asset_note", topic_asset_note)):
            if value is not UNSET:
                data[name] = value.to_dict() if hasattr(value, "to_dict") else value
        if run_owner is not None and run_id is None:
            run_id = uuid.uuid4().hex
        request = RunnerRequest(session_id, session.user_id, data, runtime_env or {}, registry_token, run_id)
        try:
            if askuser_answer is not None:
                answer = dict(askuser_answer)
                if not answer.get("answer"):
                    answer["answer"] = extract_message_text(display_message if display_message is not None else message)
                ticket = await self.runner.answer(request, answer, owner=run_owner)
            else:
                ticket = await self.runner.submit(request, owner=run_owner)
            try:
                if event_handler is not None:
                    started = await self.runner.observe_start(ticket)
                    if isinstance(started, RunResult):
                        return started
                    emit(event_handler, "chat:start", session_id, run_id=ticket.run_id,
                         log_seq=started.log_seq, mode=getattr(session, "mode", "agent"),
                         model=model_override or session_model)
                if run_owner is not None:
                    return await self.runner.wait_end(ticket, timeout=run_timeout)
                return await self.runner.observe_end(ticket, timeout=run_timeout)
            except (asyncio.CancelledError, TimeoutError, RunRejectedError):
                raise
            except Exception as error:
                raise RunObservationError(ticket, error) from error
        except (asyncio.CancelledError, TimeoutError, RunAcceptedError) as error:
            if run_owner is not None and run_id is not None:
                try:
                    await run_async_cancellation_safe(self.runner.stop(RunTicket(session_id, run_id)))
                except asyncio.CancelledError:
                    # Repeated cancellation has drained the bounded stop unit;
                    # retain the original timeout/cancellation below.
                    pass
                except Exception as stop_error:
                    error.add_note(f"StopRun failed: {type(stop_error).__name__}")
            raise

    @staticmethod
    def _fork_pause_state_lost_message() -> str:
        return "上一次等待确认的问题状态已失效，请重新发起该步骤后再继续。"

    def _lookup_loop_name_for_tool_call(
        self,
        session_id: str,
        tool_call_id: str,
    ) -> str | None:
        if not tool_call_id:
            return None
        for entry in self._session_history_entries(session_id):
            if str(entry.get("kind") or "message") != "message":
                continue
            message = entry.get("message")
            if not isinstance(message, dict) or message.get("role") != "assistant":
                continue
            for tool_call in message.get("tool_calls") or []:
                if not isinstance(tool_call, dict):
                    continue
                if str(tool_call.get("id") or "") == tool_call_id:
                    return str(entry.get("loop_name") or "root")
        return None

    def _lookup_history_entry_id_for_tool_call(
        self,
        session_id: str,
        tool_call_id: str,
        *,
        loop_name: str,
        role: str,
    ) -> str | None:
        if not tool_call_id:
            return None
        for entry in reversed(self._session_history_entries(session_id)):
            if str(entry.get("loop_name") or "root") != loop_name:
                continue
            if str(entry.get("kind") or "message") != "message":
                continue
            message = entry.get("message")
            if not isinstance(message, dict) or message.get("role") != role:
                continue
            if role == "tool":
                if str(message.get("tool_call_id") or "") == tool_call_id:
                    return str(entry.get("id") or "")
                continue
            for tool_call in message.get("tool_calls") or []:
                if not isinstance(tool_call, dict):
                    continue
                if str(tool_call.get("id") or "") == tool_call_id:
                    return str(entry.get("id") or "")
        return None
