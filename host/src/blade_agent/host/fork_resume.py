"""Fork pause routing and child resume helpers."""

from __future__ import annotations

import contextlib
from dataclasses import replace
from typing import Any

from blade_agent.core.events import emit
from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import ToolCallContext

from ._engine_helpers import extract_message_text
from .fork_pause import ChildPauseState
from .orchestrator import ChatRequest, ChatResult
from .sessions import SessionStatus


class ForkResumeMixin:
    async def _chat(
        self,
        session_id: str,
        message: Any,
        *,
        model_override: str | None = None,
        thinking_override: bool | None = None,
        branch_tip: str | None = None,
        event_handler: Any = None,
        askuser_answer: dict[str, Any] | None = None,
        registry_token: str | None = None,
    ) -> ChatResult:
        session = self._get_existing_modern_session(session_id)
        self._remember_session_event_handler(session_id, event_handler)
        if askuser_answer is None and self._session_has_pending_fork_pause(session_id):
            raise RuntimeError("当前有子智能体问题待回答，请先回答挂起的问题")

        normalized_askuser_answer = (
            self._build_askuser_answer_payload(message, askuser_answer)
            if askuser_answer is not None
            else None
        )
        pending_pause_state = self._pending_fork_pause_state(session_id)
        if pending_pause_state is not None:
            pending_tool_call_id = pending_pause_state.child_pause_tool_call_id
            answer_tool_call_id = (
                str(normalized_askuser_answer.get("tool_call_id"))
                if normalized_askuser_answer is not None
                and isinstance(normalized_askuser_answer.get("tool_call_id"), str)
                else ""
            )
            if answer_tool_call_id != pending_tool_call_id:
                raise RuntimeError("请先回答挂起的子智能体问题")
        next_branch_tip = branch_tip
        activate = getattr(self._execution_runtime, "activate_session", None)
        ctx = activate(session_id) if activate is not None else contextlib.nullcontext()
        with ctx, self._scoped_registry_token(session_id, registry_token):
            if normalized_askuser_answer is not None:
                tool_call_id = normalized_askuser_answer.get("tool_call_id")
                pause_state = (
                    self._get_fork_pause_state(tool_call_id)
                    if isinstance(tool_call_id, str) and tool_call_id
                    else None
                )
                if pause_state is not None and pause_state.session_id == session_id:
                    return await self._resume_child_fork(
                        session_id=session_id,
                        message=message,
                        askuser_answer=normalized_askuser_answer,
                        pause_state=pause_state,
                        model_override=model_override,
                        thinking_override=thinking_override,
                        event_handler=event_handler,
                        registry_token=registry_token,
                    )
                history = self._session_manager.history_store(session_id)
                loop_name = (
                    self._lookup_loop_name_for_tool_call(session_id, str(tool_call_id))
                    if isinstance(tool_call_id, str) and tool_call_id
                    else None
                ) or "root"
                next_branch_tip = history.append(
                    {
                        "kind": "ask_user_answer",
                        "loop_name": loop_name,
                        "data": dict(normalized_askuser_answer),
                    },
                    branch_tip=branch_tip,
                )

            pre_history_entries = self._session_manager.history_store(session_id).entries(
                branch_tip=next_branch_tip
            )
            interaction_start = len(pre_history_entries)
            should_generate_title = (
                message is not None
                and not any(entry.get("kind") == "message" for entry in pre_history_entries)
                and not (session.intent if session is not None else "")
            )
            result = await self._chat_orchestrator.chat(
                ChatRequest(
                    session_id=session_id,
                    message=message,
                    model_override=model_override,
                    thinking_override=thinking_override,
                    branch_tip=next_branch_tip,
                    registry_token=registry_token,
                ),
                event_handler=event_handler,
            )
            if message is not None:
                self._queue_post_chat_tasks(
                    session_id,
                    message=message,
                    interaction_start=interaction_start,
                    should_generate_title=should_generate_title,
                    interaction_messages=result.interaction_messages,
                    trace_context=result.trace_context,
                )
            return result

    async def _resume_child_fork(
        self,
        *,
        session_id: str,
        message: Any,
        askuser_answer: dict[str, Any],
        pause_state: ChildPauseState,
        model_override: str | None,
        thinking_override: bool | None,
        event_handler: Any = None,
        registry_token: str | None = None,
    ) -> ChatResult:
        if pause_state.session_id != session_id:
            raise RuntimeError("fork pause session mismatch")
        history_store = self._session_manager.history_store(session_id)
        handler = event_handler or self._event_handler_for_session(session_id)
        history_store.append(
            {
                "kind": "ask_user_answer",
                "loop_name": pause_state.child_loop_name,
                "data": dict(askuser_answer),
            }
        )

        context_builder = self._session_manager.context_builder(session_id)
        child_history = context_builder.build_child_llm_context(
            child_loop_name=pause_state.child_loop_name,
            parent_history_snapshot=pause_state.parent_llm_history_snapshot,
            initial_user_prompt=pause_state.initial_user_prompt,
        )
        child_tool_registry = self._child_tool_registry_from_pause_state(pause_state)
        child_llm_config = pause_state.llm_config
        if model_override is not None or thinking_override is not None:
            child_llm_config = replace(
                child_llm_config,
                model=model_override or child_llm_config.model,
                enable_thinking=(
                    thinking_override
                    if thinking_override is not None
                    else child_llm_config.enable_thinking
                ),
            )

        with self._scoped_registry_token(
            session_id,
            pause_state.tool_registry_token or registry_token,
        ):
            child_result = await agent_loop(
                llm=self._llm,
                llm_config=child_llm_config,
                system_prompt=pause_state.system_prompt,
                history=child_history,
                tool_specs=child_tool_registry.to_llm_schema(),
                call_tool=child_tool_registry.call_tool,
                resolve_tool_name=child_tool_registry.resolve_from_llm,
                context=ToolCallContext(
                    session_id=session_id,
                    loop_name=pause_state.child_loop_name,
                    cwd=pause_state.cwd,
                    max_turns=pause_state.max_turns_remaining,
                    trace_context=child_llm_config.extra_headers,
                    event_handler=handler,
                    mode=pause_state.mode,
                    tool_registry=child_tool_registry,
                ),
                pause_on_tools={"builtin:AskUserQuestion"},
                max_turns=pause_state.max_turns_remaining,
                event_handler=handler,
                on_entry=lambda entry: self._record_fork_entry(
                    session_id,
                    pause_state.child_loop_name,
                    entry,
                ),
                plan_progress_tracker=self._get_plan_tracker(session_id),
                tracing_provider=self._tracing_provider,
            )

        if child_result.finish_reason == "paused" and child_result.pause_tool is not None:
            new_pause_tool = {
                **dict(child_result.pause_tool),
                "source_loop": {
                    "name": pause_state.child_loop_name,
                    "description": pause_state.description,
                },
            }
            new_tool_call_id = str(new_pause_tool.get("tool_call_id") or "")
            self._pop_fork_pause_state(pause_state.child_pause_tool_call_id)
            if new_tool_call_id:
                self._set_fork_pause_state(
                    replace(
                        pause_state,
                        child_pause_tool_call_id=new_tool_call_id,
                        pause_tool=dict(child_result.pause_tool),
                        max_turns_remaining=max(
                            pause_state.max_turns_remaining - child_result.turns_used,
                            0,
                        ),
                    )
                )
            self._session_manager.index.update_status(
                session_id,
                SessionStatus.WAITING_FOR_INPUT,
            )
            end_payload: dict[str, Any] = {
                "status": "paused",
                "duration_ms": 0,
                "pause_tool_data": new_pause_tool,
            }
            pause_tool_name = new_pause_tool.get("name")
            if pause_tool_name:
                end_payload["pause_tool"] = str(pause_tool_name)
            emit(
                handler,
                "agent:end",
                session_id,
                loop_name=pause_state.child_loop_name,
                skill_id=pause_state.skill_id,
                description=pause_state.description,
                ok=True,
                error=None,
            )
            emit(handler, "chat:end", session_id, **end_payload)
            return ChatResult(
                output=child_result.output,
                status="paused",
                duration_ms=0,
                mode=pause_state.mode,
                model=child_llm_config.model,
                turns_used=child_result.turns_used,
                finish_reason=child_result.finish_reason,
                pause_tool=new_pause_tool,
                trace_context=(
                    dict(child_llm_config.extra_headers)
                    if child_llm_config.extra_headers is not None
                    else None
                ),
            )

        self._pop_fork_pause_state(pause_state.child_pause_tool_call_id)
        parent_branch_tip = self._lookup_history_entry_id_for_tool_call(
            session_id,
            pause_state.parent_tool_call_id,
            loop_name=pause_state.parent_loop_name,
            role="tool",
        )
        if parent_branch_tip is None:
            parent_branch_tip = self._lookup_history_entry_id_for_tool_call(
                session_id,
                pause_state.parent_tool_call_id,
                loop_name=pause_state.parent_loop_name,
                role="assistant",
            )
        parent_tool_result_entry_id = history_store.append(
            {
                "kind": "tool_result",
                "loop_name": pause_state.parent_loop_name,
                "data": {
                    "tool_call_id": pause_state.parent_tool_call_id,
                    "function": {"name": "fork:Agent"},
                    "content": child_result.output,
                    "is_error": False,
                },
            },
            branch_tip=parent_branch_tip,
        )
        return await self._chat_orchestrator.chat(
            ChatRequest(
                session_id=session_id,
                message=None,
                model_override=model_override,
                thinking_override=thinking_override,
                branch_tip=parent_tool_result_entry_id,
                registry_token=registry_token or pause_state.tool_registry_token,
            ),
            event_handler=event_handler,
        )

    @staticmethod
    def _build_askuser_answer_payload(
        message: Any,
        askuser_answer: dict[str, Any],
    ) -> dict[str, Any]:
        payload = dict(askuser_answer)
        if not isinstance(payload.get("answer"), str) or not str(payload.get("answer")).strip():
            answer = extract_message_text(message)
            if answer:
                payload["answer"] = answer
        return payload

    def _session_has_pending_fork_pause(self, session_id: str) -> bool:
        return any(
            state.session_id == session_id
            for state in self._fork_pause_registry.values()
        )

    def _pending_fork_pause_state(self, session_id: str) -> ChildPauseState | None:
        for state in self._fork_pause_registry.values():
            if state.session_id == session_id:
                return state
        return None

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

    def _child_tool_registry_from_pause_state(self, pause_state: ChildPauseState) -> Any:
        if pause_state.runtime_tool_names:
            return self._tool_registry.subset(
                include_tools=set(pause_state.runtime_tool_names),
            )
        return self._tool_registry.subset(
            include_providers=(
                set(pause_state.include_providers)
                if pause_state.include_providers is not None
                else None
            ),
            exclude_tools=set(pause_state.exclude_tools) or None,
        )

    def _session_history_entries(self, session_id: str) -> list[dict[str, Any]]:
        history_store = self._session_manager.history_store(session_id)
        all_entries = getattr(history_store, "all_entries", None)
        if callable(all_entries):
            return list(all_entries())
        return list(history_store.entries())
