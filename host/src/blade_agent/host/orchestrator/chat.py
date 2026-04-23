"""Chat orchestration for host services."""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.protocols.llm import LLMClient
from blade_agent.core.protocols.tracing import TracingProvider
from blade_agent.core.protocols.tool_host import ToolApproval
from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import LLMRequestConfig, ToolCallContext
from blade_agent.core.tracing import TracingLLMClient, build_trace_headers

from ..llm import ContextLengthExceeded, OpenAICompatLLMClient
from ..memory import InjectionResult, MemoryInjectionCoordinator, MemoryStore, detect_latest_skill_for_injection
from ..paths import to_display_cwd
from ..sessions import (
    ModeId,
    ModeManager,
    ModeSpec,
    SessionManager,
    SessionStatus,
    SessionTemplate,
    TEMPLATES,
    TemplateId,
)
from ..sessions.modes import ToolFilter
from ..skills import SkillRegistry
from ..tool_host import ToolRegistry
from .chat_compaction import (
    CompactionTaskState,
    cancel_compaction_task,
    maybe_run_auto_compaction,
    rebuild_retry_history,
    run_forced_retry_compaction,
    run_manual_compaction,
)
from .chat_history import (
    _emit_and_persist_tool_bridge,
    _emit_and_persist_tool_ui,
    _inject_image_attachments,
    _persist_runtime_entry,
    _sanitize_tool_bridge_in_place,
    _sanitize_tool_ui_in_place,
)
from .plan_progress import PlanProgressTracker
from .prompt import DEFAULT_BASE_PROMPT, PromptBuildResult, PromptBuilder

logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class ChatRequest:
    session_id: str
    message: Any | None
    model_override: str | None = None
    thinking_override: bool | None = None
    branch_tip: str | None = None
    registry_token: str | None = None


@dataclass(frozen=True, slots=True)
class ChatResult:
    output: str
    status: str
    duration_ms: int
    mode: str
    model: str | None = None
    turns_used: int = 0
    finish_reason: str = "completed"
    pause_tool: dict[str, Any] | None = None
    stable_prefix_length: int = 0
    system_prompt: str = ""
    user_message_injections: tuple[str, ...] = ()
    interaction_messages: tuple[dict[str, Any], ...] = ()
    trace_context: dict[str, str] | None = None


def _build_mode_tool_registry(
    registry: ToolRegistry,
    tool_filter: ToolFilter,
    extra_tools: frozenset[str],
) -> ToolRegistry:
    template_scoped_tools = frozenset().union(
        *(template.extra_tools for template in TEMPLATES.values())
    )
    include_names = tool_filter.include_names
    exclude_names = set(tool_filter.exclude_names)
    if include_names is None:
        exclude_names.update(template_scoped_tools - set(extra_tools))
        if not exclude_names:
            return registry
        return registry.subset(exclude_tools=exclude_names)

    allowed = set(include_names)
    allowed.update(extra_tools)
    exclude = set(registry.list_runtime_names()) - allowed
    exclude.update(exclude_names)
    return registry.subset(exclude_tools=exclude or None)


_MODE_MAX_TURNS_DEFAULT = int(ModeSpec.__dataclass_fields__["max_turns"].default)


class ChatOrchestrator:
    """Coordinate chat execution across host services."""

    def __init__(
        self,
        *,
        llm: LLMClient,
        session_manager: SessionManager,
        tool_registry: ToolRegistry,
        prompt_builder: PromptBuilder | None = None,
        skill_registry: SkillRegistry | None = None,
        memory_store: MemoryStore | None = None,
        tool_approval: ToolApproval | None = None,
        default_enable_thinking: bool | None = None,
        default_max_turns: int = 100,
        context_window: int = 0,
        event_handler: EventHandler | None = None,
        plan_progress_profile: Any | None = None,
        background_task_drainer: Callable[[str], Callable[[], list[dict[str, Any]]] | None] | None = None,
        on_bg_complete: Callable[[str, dict[str, Any]], None] | None = None,
        set_plan_tracker: Callable[[str, Any | None], None] | None = None,
        tracing_provider: TracingProvider | None = None,
        sandbox_enabled: bool = False,
        compactor_factory: Callable[[str], Any] | None = None,
        compaction_enabled: bool = False,
    ) -> None:
        self._llm = llm
        self._session_manager = session_manager
        self._tool_registry = tool_registry
        self._prompt_builder = prompt_builder or PromptBuilder()
        self._skill_registry = skill_registry
        self._memory_store = memory_store
        self._tool_approval = tool_approval
        self._default_enable_thinking = default_enable_thinking
        self._default_max_turns = default_max_turns
        self._context_window = context_window
        self._event_handler = event_handler
        self._plan_progress_profile = plan_progress_profile
        self._background_task_drainer = background_task_drainer
        self._on_bg_complete = on_bg_complete
        self._set_plan_tracker = set_plan_tracker
        self._tracing_provider = tracing_provider
        self._sandbox_enabled = sandbox_enabled
        self._compactor_factory = compactor_factory
        self._compaction_enabled = compaction_enabled
        self._running_tasks: dict[str, asyncio.Task[ChatResult]] = {}
        self._compaction_tasks: dict[str, CompactionTaskState] = {}

    @property
    def running_tasks(self) -> dict[str, asyncio.Task[ChatResult]]:
        return self._running_tasks

    def set_event_handler(self, event_handler: EventHandler | None) -> None:
        self._event_handler = event_handler

    def emit_partner_skill_installed(
        self,
        session_id: str,
        *,
        name: str,
        file_count: int,
    ) -> None:
        history_store = self._session_manager.history_store(session_id)
        current_branch_tip_ref = [history_store.active_branch]
        _emit_and_persist_tool_bridge(
            {"tool_call_id": ""},
            [
                {
                    "action": "installSkill",
                    "payload": {"name": name, "file_count": file_count},
                }
            ],
            history_store=history_store,
            current_branch_tip_ref=current_branch_tip_ref,
            session_id=session_id,
            event_handler=self._event_handler,
        )

    def _resolve_max_turns(self, mode: ModeSpec) -> int:
        if mode.max_turns == _MODE_MAX_TURNS_DEFAULT:
            return self._default_max_turns
        return mode.max_turns

    async def chat(
        self,
        request: ChatRequest,
        *,
        event_handler: EventHandler | None = None,
    ) -> ChatResult:
        existing = self._running_tasks.get(request.session_id)
        if existing is not None and not existing.done():
            raise RuntimeError(f"Session '{request.session_id}' is already running")

        task = asyncio.create_task(
            self._run_chat(request, event_handler=event_handler),
            name=f"chat:{request.session_id}",
        )
        self._running_tasks[request.session_id] = task
        try:
            return await task
        finally:
            if self._running_tasks.get(request.session_id) is task:
                self._running_tasks.pop(request.session_id, None)

    def stop(self, session_id: str) -> bool:
        stopped = False
        task = self._running_tasks.get(session_id)
        if task is not None and not task.done():
            task.cancel()
            stopped = True
        return cancel_compaction_task(session_id, self._compaction_tasks) or stopped

    async def run_manual_compaction(
        self,
        session_id: str,
        *,
        event_handler: EventHandler | None = None,
    ) -> Any:
        return await run_manual_compaction(
            compactor_factory=self._compactor_factory,
            session_id=session_id,
            history_store=self._session_manager.history_store(session_id),
            running_tasks=self._running_tasks,
            compaction_tasks=self._compaction_tasks,
            event_handler=event_handler or self._event_handler,
        )

    def _build_tracker_llm(self, profile: Any) -> LLMClient:
        llm: LLMClient = OpenAICompatLLMClient(profile)
        if self._tracing_provider is None:
            return llm
        return TracingLLMClient(llm, self._tracing_provider)

    async def _run_chat(
        self,
        request: ChatRequest,
        *,
        event_handler: EventHandler | None = None,
    ) -> ChatResult:
        session_info = self._session_manager.index.get(request.session_id)
        if session_info is None:
            raise ValueError(f"Session '{request.session_id}' not found")

        handler = event_handler or self._event_handler
        history_store = self._session_manager.history_store(request.session_id)
        context_builder = self._session_manager.context_builder(request.session_id)
        user_workspace = self._session_manager.user_workspace(request.session_id)
        template = TEMPLATES[TemplateId(str(session_info.template_id))]
        mode_manager: ModeManager = self._session_manager.mode_manager
        mode_id = mode_manager.get_mode(
            history_store,
            branch_tip=request.branch_tip,
        )
        mode = mode_manager.get_spec(mode_id)

        mode_registry = _build_mode_tool_registry(
            self._tool_registry,
            mode.tool_filter,
            template.extra_tools,
        )
        effective_max_turns = self._resolve_max_turns(mode)
        tool_specs = mode_registry.to_llm_schema()
        available_tools = mode_registry.list_tools()

        llm_history = context_builder.build_llm_context(branch_tip=request.branch_tip)
        compactor = (
            self._compactor_factory(request.session_id)
            if self._compactor_factory is not None
            else None
        )
        compacted_branch_tip = await maybe_run_auto_compaction(
            compactor=compactor,
            session_id=request.session_id,
            branch_tip=request.branch_tip,
            history_store=history_store,
            context_builder=context_builder,
            phase="entry",
            event_handler=handler,
        )
        if compacted_branch_tip is not None:
            request = replace(request, branch_tip=compacted_branch_tip)
            llm_history = context_builder.build_llm_context(branch_tip=request.branch_tip)

        # Detect current skill from history for memory injection
        current_skill: str | None = None
        if self._memory_store is not None:
            current_skill = detect_latest_skill_for_injection(llm_history)
        prompt, injection_result = self._build_prompt(
            message=request.message,
            template=template,
            mode=mode,
            session_user_id=session_info.user_id,
            session_dir=user_workspace,
            tools=available_tools,
            current_skill=current_skill,
            registry_token=request.registry_token,
        )
        llm_config = self._build_llm_config(request, mode=mode)
        chat_run_id = str(uuid.uuid4())
        first_turn_id = str(uuid.uuid4())

        # Emit memory injection event per task-18 spec
        if injection_result and injection_result["injected"]:
            memory_refs = [
                {
                    "id": m["id"],
                    "content_preview": m.get("content", "")[:80],
                    "skill_name": m.get("skill_name"),
                }
                for m in injection_result["injected"]
            ]
            emit(
                handler, "memory:inject:done",
                session_id=request.session_id,
                chat_run_id=chat_run_id,
                turn_id=first_turn_id,
                memory_refs=memory_refs,
            )
        else:
            memory_refs = []
            emit(
                handler, "memory:inject:none",
                session_id=request.session_id,
                chat_run_id=chat_run_id,
                turn_id=first_turn_id,
            )
        tracing_headers: dict[str, str] | None = None
        if self._tracing_provider is not None:
            tracing_headers = build_trace_headers(request.session_id, chat_run_id, "root")
            existing_headers = dict(llm_config.extra_headers or {})
            existing_headers.update(tracing_headers)
            llm_config = llm_config.with_extra_headers(existing_headers)
        runtime_user_message: dict[str, Any] | None = None
        interaction_messages: list[dict[str, Any]] = []
        if request.message is not None:
            runtime_message = _inject_image_attachments(request.message, user_workspace)
            runtime_user_message = {
                "role": "user",
                "content": self._inject_user_message(
                    runtime_message,
                    prompt.user_message_injections,
                ),
            }
            interaction_messages = [{"role": "user", "content": request.message}]
        current_branch_tip = (
            request.branch_tip
            if request.branch_tip is not None
            else history_store.active_branch
        )
        if request.message is not None:
            current_branch_tip = history_store.append(
                {
                    "kind": "message",
                    "loop_name": "root",
                    "message": {"role": "user", "content": request.message},
                },
                branch_tip=current_branch_tip,
            )
        # Persist memory injection for history rebuild (task 19)
        if memory_refs:
            current_branch_tip = history_store.append(
                {
                    "kind": "memory_inject",
                    "loop_name": "root",
                    "data": {
                        "chat_run_id": chat_run_id,
                        "turn_id": first_turn_id,
                        "memory_refs": memory_refs,
                    },
                },
                branch_tip=current_branch_tip,
            )
        current_branch_tip_ref = [current_branch_tip]
        plan_progress_tracker: PlanProgressTracker | None = None
        plan_path = user_workspace / "PLAN.yaml"
        if mode.id == ModeId.EXECUTING and plan_path.exists():
            plan_progress_tracker = PlanProgressTracker(
                plan_yaml_path=plan_path,
                profile=self._plan_progress_profile,
                event_handler=handler,
                session_id=request.session_id,
                llm_factory=self._build_tracker_llm,
                history_store=history_store,
                trace_context=tracing_headers,
            )

        def _record_interaction_message(entry: dict[str, Any]) -> str:
            return _persist_shared_entry(
                "root",
                entry,
                record_interaction=True,
            )

        def _persist_shared_entry(
            loop_name: str,
            entry: dict[str, Any],
            *,
            record_interaction: bool = False,
        ) -> str:
            entry_payload = dict(entry)
            turn_id = (
                str(entry_payload.pop("_turn_id"))
                if isinstance(entry_payload.get("_turn_id"), str)
                else None
            )
            ui = _sanitize_tool_ui_in_place(entry_payload)
            bridges = _sanitize_tool_bridge_in_place(entry_payload)
            if record_interaction and not isinstance(entry_payload.get("kind"), str):
                interaction_messages.append(dict(entry_payload))
            if isinstance(entry_payload.get("kind"), str):
                payload = dict(entry_payload)
                payload["loop_name"] = loop_name
            else:
                payload = {
                    "kind": "message",
                    "loop_name": loop_name,
                    "message": entry_payload,
                }
            if turn_id:
                payload["id"] = turn_id
            entry_id = _persist_runtime_entry(
                history_store,
                payload,
                current_branch_tip_ref=current_branch_tip_ref,
            )
            if ui is not None:
                _emit_and_persist_tool_ui(
                    entry_payload,
                    ui,
                    history_store=history_store,
                    current_branch_tip_ref=current_branch_tip_ref,
                    session_id=request.session_id,
                    event_handler=handler,
                    loop_name=loop_name,
                )
            if bridges:
                _emit_and_persist_tool_bridge(
                    entry_payload,
                    bridges,
                    history_store=history_store,
                    current_branch_tip_ref=current_branch_tip_ref,
                    session_id=request.session_id,
                    event_handler=handler,
                    loop_name=loop_name,
                )
            return entry_id

        async def _call_agent_loop(history: list[dict[str, Any]]) -> Any:
            return await agent_loop(
                llm=self._llm,
                llm_config=llm_config,
                system_prompt=prompt.system_prompt,
                history=history,
                tool_specs=tool_specs,
                call_tool=mode_registry.call_tool,
                resolve_tool_name=mode_registry.resolve_from_llm,
                context=ToolCallContext(
                    session_id=request.session_id,
                    loop_name="root",
                    cwd=str(user_workspace),
                    max_turns=effective_max_turns,
                    trace_context=tracing_headers,
                    event_handler=handler,
                    mode=mode.id.value,
                    tool_registry=mode_registry,
                    persist_entry=_persist_shared_entry,
                    turn_id_factory=lambda turn_number: (
                        first_turn_id
                        if turn_number == 1
                        else f"turn:root:{turn_number}:{uuid.uuid4().hex}"
                    ),
                    drain_background_tasks=(
                        self._background_task_drainer(request.session_id)
                        if self._background_task_drainer is not None
                        else None
                    ),
                    on_background_task_completed=self._on_bg_complete,
                ),
                pause_on_tools=set(mode.pause_on_tools) or None,
                max_turns=effective_max_turns,
                tool_approval=self._tool_approval,
                event_handler=handler,
                on_entry=_record_interaction_message,
                plan_progress_tracker=plan_progress_tracker,
                tracing_provider=self._tracing_provider,
            )

        started = time.monotonic()
        tracker_registered = False

        def _finish_tracing(status: str, duration_ms: int) -> None:
            if self._tracing_provider is None:
                return
            try:
                self._tracing_provider.on_chat_end(
                    session_id=request.session_id,
                    chat_run_id=chat_run_id,
                    loop_name="root",
                    metadata={"status": status, "duration_ms": duration_ms},
                )
            except Exception:
                pass
            try:
                self._tracing_provider.flush()
            except Exception:
                pass

        try:
            if self._set_plan_tracker is not None:
                self._set_plan_tracker(request.session_id, plan_progress_tracker)
                tracker_registered = True

            self._session_manager.index.update_status(request.session_id, SessionStatus.RUNNING)
            emit(handler, "chat:start", request.session_id, message=self._message_preview(request.message))
            if self._tracing_provider is not None:
                try:
                    self._tracing_provider.on_chat_start(
                        session_id=request.session_id,
                        chat_run_id=chat_run_id,
                        loop_name="root",
                        metadata={"mode": mode.id.value, "model": llm_config.model},
                    )
                except Exception:
                    pass

            try:
                loop_result = await _call_agent_loop(
                    [*llm_history, runtime_user_message]
                    if runtime_user_message is not None
                    else list(llm_history)
                )
            except ContextLengthExceeded as exc:
                try:
                    retry_branch_tip = await run_forced_retry_compaction(
                        compactor=compactor,
                        session_id=request.session_id,
                        branch_tip=current_branch_tip_ref[0],
                        event_handler=handler,
                    )
                except Exception:
                    logger.exception(
                        "forced retry compaction failed for session %s",
                        request.session_id,
                    )
                    raise
                if retry_branch_tip is None:
                    raise RuntimeError("当前对话超出模型上下文限制，请开启新会话") from exc
                current_branch_tip_ref[0] = retry_branch_tip
                llm_history = context_builder.build_llm_context(branch_tip=retry_branch_tip)
                try:
                    retry_history = (
                        rebuild_retry_history(
                            llm_history,
                            original_user_message=request.message,
                            runtime_user_message=runtime_user_message,
                        )
                        if runtime_user_message is not None
                        else list(llm_history)
                    )
                    loop_result = await _call_agent_loop(retry_history)
                except ContextLengthExceeded as retry_exc:
                    raise RuntimeError("上下文整理后仍超出模型限制，请开启新会话") from retry_exc
        except asyncio.CancelledError:
            duration_ms = int((time.monotonic() - started) * 1000)
            self._session_manager.index.update_status(
                request.session_id,
                SessionStatus.INTERRUPTED,
            )
            emit(
                handler,
                "chat:end",
                request.session_id,
                status="interrupted",
                duration_ms=duration_ms,
            )
            _finish_tracing("interrupted", duration_ms)
            raise
        except Exception as exc:
            duration_ms = int((time.monotonic() - started) * 1000)
            self._session_manager.index.update_status(request.session_id, SessionStatus.FAILED)
            emit(handler, "system:error", request.session_id, message=str(exc))
            emit(
                handler,
                "chat:end",
                request.session_id,
                status="failed",
                duration_ms=duration_ms,
            )
            _finish_tracing("failed", duration_ms)
            raise
        finally:
            if tracker_registered and self._set_plan_tracker is not None:
                self._set_plan_tracker(request.session_id, None)

        await maybe_run_auto_compaction(
            compactor=compactor,
            session_id=request.session_id,
            branch_tip=current_branch_tip_ref[0],
            history_store=history_store,
            context_builder=context_builder,
            phase="exit",
            event_handler=handler,
        )

        duration_ms = int((time.monotonic() - started) * 1000)
        paused = loop_result.pause_tool is not None
        empty_output = not paused and not (loop_result.output or "").strip()
        if empty_output:
            diagnostic = (
                "LLM 返回空响应（无文本、无工具调用）。请检查 LLM 服务是否可用、"
                f"模型 {llm_config.model} 是否正确，或查看服务端日志。"
            )
            logger.error("agent_loop returned empty output for session %s: %s", request.session_id, diagnostic)
            emit(handler, "system:error", request.session_id, message=diagnostic)
            self._session_manager.index.update_status(request.session_id, SessionStatus.FAILED)
        else:
            self._session_manager.index.update_status(
                request.session_id,
                SessionStatus.WAITING_FOR_INPUT if paused else SessionStatus.COMPLETED,
            )
        status = "failed" if empty_output else ("paused" if paused else "completed")
        end_payload: dict[str, Any] = {
            "status": status,
            "duration_ms": duration_ms,
        }
        if loop_result.pause_tool:
            pause_tool_name = loop_result.pause_tool.get("name")
            if pause_tool_name:
                end_payload["pause_tool"] = str(pause_tool_name)
            end_payload["pause_tool_data"] = dict(loop_result.pause_tool)
        emit(
            handler,
            "chat:end",
            request.session_id,
            **end_payload,
        )
        _finish_tracing(status, duration_ms)
        return ChatResult(
            output=loop_result.output,
            status=status,
            duration_ms=duration_ms,
            mode=mode.id.value,
            model=llm_config.model,
            turns_used=loop_result.turns_used,
            finish_reason=loop_result.finish_reason,
            pause_tool=loop_result.pause_tool,
            system_prompt=prompt.system_prompt,
            user_message_injections=prompt.user_message_injections,
            interaction_messages=tuple(interaction_messages),
            trace_context=dict(tracing_headers) if tracing_headers else None,
        )

    def _build_prompt(
        self,
        *,
        message: Any | None,
        template: SessionTemplate,
        mode: ModeSpec,
        session_user_id: str | None,
        session_dir: Any,
        tools: list[Any],
        current_skill: str | None = None,
        registry_token: str | None = None,
    ) -> tuple[PromptBuildResult, InjectionResult | None]:
        memories_text = ""
        injection_result: InjectionResult | None = None
        if self._memory_store is not None:
            coordinator = MemoryInjectionCoordinator(self._memory_store)
            injection_result = coordinator.inject(
                user_id=session_user_id, skill_name=current_skill,
            )
            memories_text = injection_result["text"]

        session_skills = (
            self._skill_registry.get_session_skills(session_dir)
            if self._skill_registry is not None
            else []
        )
        auto_search_results = (
            self._skill_registry.auto_search(
                message, session_dir=session_dir, registry_token=registry_token,
            )
            if self._skill_registry is not None and message is not None
            else []
        )
        remote_auto_search = [item for item in auto_search_results if not item.local]
        cwd_display = to_display_cwd(
            session_dir,
            sandbox_enabled=self._sandbox_enabled,
        )
        prompt = self._prompt_builder.build_prompt(
            template=template,
            mode=mode,
            base_prompt=DEFAULT_BASE_PROMPT,
            tools=tools,
            skills=session_skills,
            memory=memories_text,
            auto_search_skills=remote_auto_search,
            cwd=cwd_display,
            user_workspace=Path(session_dir),
            sandbox_enabled=self._sandbox_enabled,
            compaction_enabled=self._compaction_enabled,
        )
        return prompt, injection_result

    def _build_llm_config(
        self,
        request: ChatRequest,
        *,
        mode: ModeSpec,
    ) -> LLMRequestConfig:
        session_config = self._session_manager.get_session_config(request.session_id)
        enable_thinking = (
            request.thinking_override
            if request.thinking_override is not None
            else (
                session_config.enable_thinking
                if session_config.enable_thinking is not None
                else self._default_enable_thinking
            )
        )
        return LLMRequestConfig(
            model=(
                request.model_override
                or mode.model_override
                or session_config.model
                or self._llm.default_model
            ),
            enable_thinking=enable_thinking,
            context_window=self._context_window,
        )
    @staticmethod
    def _inject_user_message(message: Any | None, injections: tuple[str, ...]) -> Any | None:
        if message is None:
            return None
        if not injections:
            return message
        prefix = "\n\n".join(item for item in injections if item)
        if not prefix:
            return message
        if isinstance(message, str):
            return f"{prefix}\n\n{message}"
        if isinstance(message, list):
            return [{"type": "text", "text": prefix}, *message]
        return f"{prefix}\n\n{message}"

    @staticmethod
    def _message_preview(message: Any | None) -> str:
        if message is None:
            return ""
        if isinstance(message, str):
            return message
        if isinstance(message, list):
            parts: list[str] = []
            for item in message:
                if isinstance(item, dict) and item.get("type") == "text":
                    parts.append(str(item.get("text", "")))
            return " ".join(part for part in parts if part).strip()
        return str(message)
