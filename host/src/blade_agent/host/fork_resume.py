"""Fork pause routing and child resume helpers."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from dataclasses import dataclass, replace
from functools import wraps
from typing import Any

from blade_agent.core.events import emit
from blade_agent.core.protocols.tool_host import ToolApproval
from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import ToolCallContext

from ._engine_helpers import (
    build_loop_turn_id_factory,
    extract_message_text,
)
from .fork_pause import ChildPauseState, build_child_pause_entry
from .knowledge_base import KnowledgeBaseSelection
from .topic_assets import TopicAssetSelection
from .orchestrator.chat_types import ChatRequest, ChatResult
from .sessions import SessionStatus, is_daemon_backed
from .sessions.activity_lease import sandbox_activity
from .sessions.console_selection import load_history_with_selection
from .tool_host import MutableLoopToolRegistry

logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class _PendingHistoryPause:
    child_loop_name: str
    child_pause_tool_call_id: str
    parent_loop_name: str
    parent_tool_call_id: str
    description: str


def _reserve_chat_operation(func):
    @wraps(func)
    async def _wrapped(self, session_id: str, *args: Any, **kwargs: Any):
        reserved = kwargs.pop("_operation_reserved", False)
        capacity_release = kwargs.pop("_capacity_release", None)
        reservation = contextlib.nullcontext() if reserved else self._chat_operation(session_id)
        with reservation:
            capacity = contextlib.nullcontext() if capacity_release is not None else self._chat_capacity(session_id)
            async with capacity:
                try:
                    return await func(self, session_id, *args, **kwargs)
                finally:
                    if capacity_release is not None:
                        await capacity_release()

    return _wrapped


class ForkResumeMixin:
    def _chat_capacity(self, session_id: str):
        from .sandbox import SandboxResourceLimits

        return sandbox_activity(
            self._session_manager.workspace / ".sessions.db", session_id,
            getattr(self, "_session_capacity_reader", None)
            or (lambda: SandboxResourceLimits().max_active_sessions_per_user),
        )

    @_reserve_chat_operation
    async def _chat(
        self,
        session_id: str,
        message: Any,
        *,
        model_override: str | None = None,
        thinking_override: bool | None = None,
        reasoning_level_override: str | None = None,
        branch_tip: str | None = None,
        event_handler: Any = None,
        display_message: Any | None = None,
        client_request_id: str | None = None,
        askuser_answer: dict[str, Any] | None = None,
        registry_token: str | None = None,
        tool_approval_override: ToolApproval | None = None,
        headless: bool = False,
        output_schema: dict[str, Any] | None = None,
        submit_result_validator: Any | None = None,
        compaction_ratio: float | None = None,
        start_reason: str = "user",
        app_runtime_note: str | None = None,
        room_note: str | None = None,
        kb_note: KnowledgeBaseSelection | None = None,
        topic_asset_refs: list[dict[str, str]] | None = None,
        topic_asset_note: TopicAssetSelection | None = None,
    ) -> ChatResult:
        self.ensure_daemon_session_path(session_id)
        session = self._get_existing_modern_session(session_id)
        runtime_index = getattr(self, "_session_runtime_index", None)
        runtime_binding = (
            runtime_index.get(session_id) if runtime_index is not None else None
        )
        if topic_asset_refs and runtime_binding is not None and runtime_binding.runtime_type != "sandbox":
            raise ValueError("主题资产引用仅支持沙盒会话")
        if runtime_binding is None or not is_daemon_backed(runtime_binding.runtime_type):
            await self.ensure_user_home_async(session.user_id)
        self._remember_session_event_handler(session_id, event_handler)
        session_model = getattr(session, "model", None)
        if (
            model_override is None
            and isinstance(session_model, str)
            and session_model.strip()
        ):
            resolved_model = await self.resolve_session_model(
                session_model,
                getattr(session, "user_id", None),
            )
            if resolved_model != session_model:
                self.update_session_model(session_id, resolved_model)
                model_override = resolved_model
                emit(
                    event_handler or self._event_handler_for_session(session_id),
                    "session:updated",
                    session_id,
                    model=resolved_model,
                )
        pending_history_pause = await asyncio.to_thread(self._history_pending_fork_pause, session_id, branch_tip=branch_tip)
        if askuser_answer is None and pending_history_pause is not None:
            if self._get_fork_pause_state(pending_history_pause.child_pause_tool_call_id) is None:
                raise RuntimeError(self._fork_pause_state_lost_message())
            askuser_answer = self._build_pending_fork_pause_answer(
                message=message,
                pending_history_pause=pending_history_pause,
            )
            if askuser_answer is None:
                raise RuntimeError("当前有子智能体问题待回答，请先回答挂起的问题")

        normalized_askuser_answer = (
            self._build_askuser_answer_payload(message, askuser_answer)
            if askuser_answer is not None
            else None
        )
        pending_pause_state = self._pending_fork_pause_state(session_id)
        if pending_history_pause is not None:
            pending_tool_call_id = pending_history_pause.child_pause_tool_call_id
            answer_tool_call_id = (
                str(normalized_askuser_answer.get("tool_call_id"))
                if normalized_askuser_answer is not None
                and isinstance(normalized_askuser_answer.get("tool_call_id"), str)
                else ""
            )
            if answer_tool_call_id != pending_tool_call_id:
                raise RuntimeError("请先回答挂起的子智能体问题")
            if pending_pause_state is None:
                raise RuntimeError(self._fork_pause_state_lost_message())
        next_branch_tip = branch_tip
        activate = getattr(self._execution_runtime, "activate_session", None)
        ctx = activate(session_id) if activate is not None else contextlib.nullcontext()
        with (
            ctx,
            self._scoped_registry_token(session_id, registry_token),
        ):
            pre_chat_history = None
            if normalized_askuser_answer is not None:
                tool_call_id = normalized_askuser_answer.get("tool_call_id")
                pause_state = (
                    self._get_fork_pause_state(tool_call_id)
                    if isinstance(tool_call_id, str) and tool_call_id
                    else None
                )
                if pause_state is not None and pause_state.session_id == session_id:
                    pre_chat_history = await asyncio.to_thread(
                        load_history_with_selection, self._session_manager, session_id,
                        model_override or session_model, reasoning_level_override, thinking_override,
                        runtime_binding is not None and runtime_binding.runtime_type == "sandbox",
                    )
                    interaction_start = len(pre_chat_history.entries())
                    result = await self._resume_child_fork(
                        session_id=session_id,
                        message=message,
                        display_message=display_message,
                        client_request_id=client_request_id,
                        askuser_answer=normalized_askuser_answer,
                        pause_state=pause_state,
                        model_override=model_override,
                        thinking_override=thinking_override,
                        reasoning_level_override=reasoning_level_override,
                        event_handler=event_handler,
                        registry_token=registry_token,
                        tool_approval_override=tool_approval_override,
                        headless=headless,
                        output_schema=output_schema,
                        compaction_ratio=compaction_ratio,
                    )
                    await self._queue_post_chat_tasks(
                        session_id,
                        message=message,
                        interaction_start=interaction_start,
                        generate_followup=(
                            not headless and result.status == "completed"
                        ),
                        interaction_messages=result.interaction_messages,
                        trace_context=result.trace_context,
                        llm_config=result.llm_config,
                        workspace_cwd=result.workspace_cwd,
                        event_handler=event_handler,
                    )
                    return result
                pre_chat_history = await asyncio.to_thread(
                    load_history_with_selection, self._session_manager, session_id,
                    model_override or session_model, reasoning_level_override, thinking_override,
                    runtime_binding is not None and runtime_binding.runtime_type == "sandbox",
                )
                loop_name = (
                    self._lookup_loop_name_for_tool_call(session_id, str(tool_call_id))
                    if isinstance(tool_call_id, str) and tool_call_id
                    else None
                ) or "root"
                next_branch_tip = pre_chat_history.append(
                    {
                        "kind": "ask_user_answer",
                        "loop_name": loop_name,
                        "data": dict(normalized_askuser_answer),
                    },
                    branch_tip=branch_tip,
                )
                emit(
                    event_handler or self._event_handler_for_session(session_id),
                    "loop:ask_user_answer",
                    session_id,
                    loop_name=loop_name,
                    tool_call_id=str(normalized_askuser_answer.get("tool_call_id") or ""),
                    entry_id=next_branch_tip,
                    answer_data=dict(normalized_askuser_answer),
                )

            if pre_chat_history is None:
                pre_chat_history = await asyncio.to_thread(
                    load_history_with_selection, self._session_manager, session_id,
                    model_override or session_model, reasoning_level_override, thinking_override,
                    runtime_binding is not None and runtime_binding.runtime_type == "sandbox",
                )
            pre_history_entries = pre_chat_history.entries(
                branch_tip=next_branch_tip
            )
            interaction_start = len(pre_history_entries)
            result = await self._chat_orchestrator.chat(
                ChatRequest(
                    session_id=session_id,
                    message=message,
                    display_message=display_message,
                    client_request_id=client_request_id,
                    model_override=model_override,
                    thinking_override=thinking_override,
                    reasoning_level_override=reasoning_level_override,
                    branch_tip=next_branch_tip,
                    registry_token=registry_token,
                    tool_approval_override=tool_approval_override,
                    headless=headless,
                    output_schema=output_schema,
                    submit_result_validator=submit_result_validator,
                    compaction_ratio=compaction_ratio,
                    start_reason=(
                        "ask-user-resume"
                        if normalized_askuser_answer is not None
                        else start_reason
                    ),
                    app_runtime_note=app_runtime_note,
                    room_note=room_note,
                    kb_note=kb_note,
                    topic_asset_refs=topic_asset_refs,
                    topic_asset_note=topic_asset_note,
                ),
                event_handler=event_handler,
            )
            if message is not None:
                await self._queue_post_chat_tasks(
                    session_id,
                    message=message,
                    interaction_start=interaction_start,
                    generate_followup=(
                        not headless and result.status == "completed"
                    ),
                    interaction_messages=result.interaction_messages,
                    trace_context=result.trace_context,
                    llm_config=result.llm_config,
                    workspace_cwd=result.workspace_cwd,
                    event_handler=event_handler,
                )
            return result

    async def _resume_child_fork(
        self,
        *,
        session_id: str,
        message: Any,
        display_message: Any | None,
        client_request_id: str | None,
        askuser_answer: dict[str, Any],
        pause_state: ChildPauseState,
        model_override: str | None,
        thinking_override: bool | None,
        reasoning_level_override: str | None,
        event_handler: Any = None,
        registry_token: str | None = None,
        tool_approval_override: ToolApproval | None = None,
        headless: bool = False,
        output_schema: dict[str, Any] | None = None,
        compaction_ratio: float | None = None,
    ) -> ChatResult:
        if pause_state.session_id != session_id:
            raise RuntimeError("fork pause session mismatch")
        history_store = await asyncio.to_thread(self._session_manager.history_store, session_id)
        handler = event_handler or self._event_handler_for_session(session_id)
        answer_data = dict(askuser_answer)
        display_answer = extract_message_text(
            display_message if display_message is not None else message
        )
        if display_answer:
            answer_data["answer"] = display_answer
        answer_entry_id = history_store.append(
            {
                "kind": "ask_user_answer",
                "loop_name": pause_state.child_loop_name,
                "data": answer_data,
                **({"client_request_id": client_request_id} if client_request_id else {}),
            }
        )
        emit(
            handler,
            "loop:ask_user_answer",
            session_id,
            loop_name=pause_state.child_loop_name,
            tool_call_id=str(askuser_answer.get("tool_call_id") or ""),
            entry_id=answer_entry_id,
            answer_data=answer_data,
            client_request_id=client_request_id,
        )

        context_builder = await asyncio.to_thread(self._session_manager.context_builder, session_id)
        child_history = context_builder.build_child_llm_context(
            child_loop_name=pause_state.child_loop_name,
            parent_history_snapshot=pause_state.parent_llm_history_snapshot,
            initial_user_prompt=pause_state.initial_user_prompt,
        )
        child_tool_registry = self._child_tool_registry_from_pause_state(pause_state)
        child_llm_config = pause_state.llm_config
        turn_id_factory = build_loop_turn_id_factory(pause_state.child_loop_name)
        workspace_context = self._workspace_context_for_session(session_id)
        if (
            model_override is not None
            or thinking_override is not None
            or reasoning_level_override is not None
        ):
            child_llm_config = replace(
                child_llm_config,
                model=model_override or child_llm_config.model,
                enable_thinking=(
                    thinking_override
                    if thinking_override is not None
                    else child_llm_config.enable_thinking
                ),
                reasoning_level=(
                    reasoning_level_override
                    if reasoning_level_override is not None
                    else child_llm_config.reasoning_level
                ),
            )

        with self._scoped_registry_token(
            session_id,
            pause_state.tool_registry_token or registry_token,
        ):
            async def _resolve_child_system_prompt() -> str:
                # 续跑复用派生时冻结的系统提示词。用户偏好已随 Context 固化在
                # initial_user_prompt 里，这里再读一次会让同一次运行中途变脸。
                return pause_state.system_prompt

            child_result = await agent_loop(
                llm=self._get_session_llm(session_id, child_llm_config.model),
                llm_config=child_llm_config,
                system_prompt=pause_state.system_prompt,
                history=child_history,
                get_tool_specs=child_tool_registry.to_llm_schema,
                call_tool=child_tool_registry.call_tool,
                resolve_tool_name=child_tool_registry.resolve_from_llm,
                context=ToolCallContext(
                    session_id=session_id,
                    loop_name=pause_state.child_loop_name,
                    cwd=pause_state.cwd,
                    runtime_home=workspace_context.runtime_home,
                    path_namespace=workspace_context.path_namespace,
                    max_turns=pause_state.max_turns_remaining,
                    trace_context=child_llm_config.extra_headers,
                    event_handler=handler,
                    mode=pause_state.mode,
                    tool_registry=child_tool_registry,
                    turn_id_factory=turn_id_factory,
                    model=child_llm_config.model,
                ),
                pause_on_tools={"builtin:AskUserQuestion"},
                max_turns=pause_state.max_turns_remaining,
                event_handler=handler,
                on_entry=lambda entry: self._record_fork_entry(
                    session_id,
                    pause_state.child_loop_name,
                    entry,
                    handler,
                ),
                plan_progress_tracker=self._get_plan_tracker(session_id),
                tracing_provider=self._tracing_provider,
                system_prompt_resolver=_resolve_child_system_prompt,
            )

        if child_result.finish_reason == "paused" and child_result.pause_tool is not None:
            new_pause_tool = {
                **dict(child_result.pause_tool),
                "parent_fork_tool_call_id": pause_state.parent_tool_call_id,
                "source_loop": {
                    "name": pause_state.child_loop_name,
                    "description": pause_state.description,
                },
            }
            new_tool_call_id = str(new_pause_tool.get("tool_call_id") or "")
            self._pop_fork_pause_state(pause_state.child_pause_tool_call_id)
            if new_tool_call_id:
                dynamic_snapshot = getattr(
                    child_tool_registry,
                    "dynamic_tool_entries",
                    None,
                )
                dynamic_entries = (
                    tuple(dynamic_snapshot())
                    if callable(dynamic_snapshot)
                    else ()
                )
                self._set_fork_pause_state(
                    replace(
                        pause_state,
                        child_pause_tool_call_id=new_tool_call_id,
                        pause_tool=dict(child_result.pause_tool),
                        runtime_tool_names=frozenset(
                            child_tool_registry.list_runtime_names()
                        ),
                        dynamic_tool_entries=dynamic_entries,
                        max_turns_remaining=max(
                            pause_state.max_turns_remaining - child_result.turns_used,
                            0,
                        ),
                    )
                )
            history_store.append(
                build_child_pause_entry(
                    parent_loop_name=pause_state.parent_loop_name,
                    parent_tool_call_id=pause_state.parent_tool_call_id,
                    child_loop_name=pause_state.child_loop_name,
                    description=pause_state.description,
                    pause_tool_data=dict(child_result.pause_tool),
                )
            )
            emit(
                handler,
                "loop:child_pause",
                session_id,
                loop_name=pause_state.child_loop_name,
                child_loop_name=pause_state.child_loop_name,
                child_pause_tool_call_id=new_tool_call_id,
                parent_loop_name=pause_state.parent_loop_name,
                parent_fork_tool_call_id=pause_state.parent_tool_call_id,
                description=pause_state.description,
                pause_tool_data=new_pause_tool,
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
                run_status="paused",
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
        )
        return await self._chat_orchestrator.chat(
            ChatRequest(
                session_id=session_id,
                message=None,
                model_override=model_override,
                thinking_override=thinking_override,
                reasoning_level_override=reasoning_level_override,
                branch_tip=parent_tool_result_entry_id,
                registry_token=registry_token or pause_state.tool_registry_token,
                tool_approval_override=tool_approval_override,
                headless=headless,
                output_schema=output_schema,
                compaction_ratio=compaction_ratio,
                start_reason="parent-continuation",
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

    @staticmethod
    def _build_pending_fork_pause_answer(
        *,
        message: Any,
        pending_history_pause: _PendingHistoryPause,
    ) -> dict[str, Any] | None:
        answer_text = extract_message_text(message)
        if not answer_text:
            return None
        return {
            "tool_call_id": pending_history_pause.child_pause_tool_call_id,
            "selections": {},
            "custom": {"0": answer_text},
        }

    def _session_has_pending_fork_pause(self, session_id: str) -> bool:
        return self._history_pending_fork_pause(session_id) is not None

    def _pending_fork_pause_state(self, session_id: str) -> ChildPauseState | None:
        pending = self._history_pending_fork_pause(session_id)
        if pending is None:
            return None
        return self._get_fork_pause_state(pending.child_pause_tool_call_id)

    def _history_pending_fork_pause(
        self,
        session_id: str,
        *,
        branch_tip: str | None = None,
    ) -> _PendingHistoryPause | None:
        answered_tool_call_ids: set[str] = set()
        history_store = self._session_manager.history_store(session_id)
        for entry in reversed(history_store.entries(branch_tip=branch_tip)):
            kind = str(entry.get("kind") or "message")
            data = entry.get("data")
            if not isinstance(data, dict):
                continue
            if kind == "ask_user_answer":
                tool_call_id = str(data.get("tool_call_id") or "")
                if tool_call_id:
                    answered_tool_call_ids.add(tool_call_id)
                continue
            if kind != "child_pause":
                continue
            tool_call_id = str(
                data.get("child_pause_tool_call_id")
                or ((data.get("pause_tool_data") or {}).get("tool_call_id") if isinstance(data.get("pause_tool_data"), dict) else "")
                or ""
            )
            if not tool_call_id or tool_call_id in answered_tool_call_ids:
                continue
            source_loop = data.get("source_loop")
            if not isinstance(source_loop, dict):
                source_loop = ((data.get("pause_tool_data") or {}).get("source_loop") if isinstance(data.get("pause_tool_data"), dict) else None)
            return _PendingHistoryPause(
                child_loop_name=str(
                    data.get("child_loop_name")
                    or (source_loop.get("name") if isinstance(source_loop, dict) else "")
                    or ""
                ),
                child_pause_tool_call_id=tool_call_id,
                parent_loop_name=str(entry.get("loop_name") or "root"),
                parent_tool_call_id=str(data.get("parent_fork_tool_call_id") or ""),
                description=str(
                    (source_loop.get("description") if isinstance(source_loop, dict) else "")
                    or ""
                ),
            )
        return None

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

    def _child_tool_registry_from_pause_state(self, pause_state: ChildPauseState) -> Any:
        if pause_state.runtime_tool_names:
            registry = MutableLoopToolRegistry(
                self._tool_registry.subset(
                    include_tools=set(pause_state.runtime_tool_names),
                )
            )
            dynamic_entries = [
                entry for entry in pause_state.dynamic_tool_entries
                if getattr(entry, "runtime_name", "") in pause_state.runtime_tool_names
            ]
            if dynamic_entries:
                registry.load_dynamic_tools(dynamic_entries)
            return registry
        return MutableLoopToolRegistry(
            self._tool_registry.subset(
                include_providers=(
                    set(pause_state.include_providers)
                    if pause_state.include_providers is not None
                    else None
                ),
                exclude_tools=set(pause_state.exclude_tools) or None,
            )
        )

    def _session_history_entries(self, session_id: str) -> list[dict[str, Any]]:
        history_store = self._session_manager.history_store(session_id)
        all_entries = getattr(history_store, "all_entries", None)
        if callable(all_entries):
            return list(all_entries())
        return list(history_store.entries())
