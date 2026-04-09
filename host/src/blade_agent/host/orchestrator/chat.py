"""Chat orchestration for host services."""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.protocols.llm import LLMClient
from blade_agent.core.protocols.tracing import TracingProvider
from blade_agent.core.protocols.tool_host import ToolApproval
from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import LLMRequestConfig, ToolCallContext
from blade_agent.core.tracing import TracingLLMClient, build_trace_headers

from ..llm import OpenAICompatLLMClient
from ..memory import InjectionResult, MemoryInjectionCoordinator, MemoryStore, detect_latest_skill_for_injection
from ..sessions import SessionManager, SessionStatus, is_skill_editor_entry_type
from ..skills import SkillRegistry
from ..tool_host import ToolRegistry
from .plan_progress import PlanProgressTracker
from .prompt import DEFAULT_BASE_PROMPT, PromptBuildResult, PromptBuilder


def _persist_runtime_entry(
    history_store: Any,
    message: dict[str, Any],
    *,
    current_branch_tip_ref: list[str | None],
) -> str:
    entry_id = history_store.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": message,
        },
        branch_tip=current_branch_tip_ref[0],
    )
    current_branch_tip_ref[0] = entry_id
    return entry_id


@dataclass(frozen=True, slots=True)
class ChatRequest:
    session_id: str
    message: Any
    model_override: str | None = None
    thinking_override: bool | None = None
    branch_tip: str | None = None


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
        event_handler: EventHandler | None = None,
        plan_progress_profile: Any | None = None,
        background_task_drainer: Callable[[str], Callable[[], list[dict[str, Any]]] | None] | None = None,
        on_bg_complete: Callable[[str, dict[str, Any]], None] | None = None,
        set_plan_tracker: Callable[[str, Any | None], None] | None = None,
        tracing_provider: TracingProvider | None = None,
    ) -> None:
        self._llm = llm
        self._session_manager = session_manager
        self._tool_registry = tool_registry
        self._prompt_builder = prompt_builder or PromptBuilder()
        self._skill_registry = skill_registry
        self._memory_store = memory_store
        self._tool_approval = tool_approval
        self._default_enable_thinking = default_enable_thinking
        self._event_handler = event_handler
        self._plan_progress_profile = plan_progress_profile
        self._background_task_drainer = background_task_drainer
        self._on_bg_complete = on_bg_complete
        self._set_plan_tracker = set_plan_tracker
        self._tracing_provider = tracing_provider
        self._running_tasks: dict[str, asyncio.Task[ChatResult]] = {}

    @property
    def running_tasks(self) -> dict[str, asyncio.Task[ChatResult]]:
        return self._running_tasks

    def set_event_handler(self, event_handler: EventHandler | None) -> None:
        self._event_handler = event_handler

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
        task = self._running_tasks.get(session_id)
        if task is None or task.done():
            return False
        task.cancel()
        return True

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
        session_dir = self._session_manager.session_dir(request.session_id)
        mode = self._session_manager.get_mode(
            request.session_id,
            branch_tip=request.branch_tip,
        )
        policy = self._session_manager.mode_manager.get_policy(mode)

        exclude_tools = set(policy.disallowed_tools or set())
        if not is_skill_editor_entry_type(session_info.entry_type):
            exclude_tools.update(
                {"builtin:ListSessions", "builtin:GetSessionHistory"}
            )
        if policy.allowed_tools is not None:
            allowed_runtime_tools = set(policy.allowed_tools)
            available_runtime_tools = set(
                self._tool_registry.list_runtime_names(
                    include_providers=policy.allowed_providers,
                )
            )
            exclude_tools.update(available_runtime_tools - allowed_runtime_tools)
        scoped_registry = self._tool_registry.subset(
            include_providers=policy.allowed_providers,
            exclude_tools=exclude_tools or None,
        )
        loop_params = self._session_manager.mode_manager.resolve_loop_params(
            policy,
            scoped_registry,
        )
        tool_specs = scoped_registry.to_llm_schema()
        available_tools = scoped_registry.list_tools()

        llm_history = context_builder.build_llm_context(branch_tip=request.branch_tip)

        # Detect current skill from history for memory injection
        current_skill: str | None = None
        if self._memory_store is not None:
            current_skill = detect_latest_skill_for_injection(llm_history)

        prompt, injection_result = self._build_prompt(
            session_id=request.session_id,
            message=request.message,
            mode=mode,
            branch_tip=request.branch_tip,
            session_user_id=session_info.user_id,
            session_dir=session_dir,
            tools=available_tools,
            current_skill=current_skill,
        )
        llm_config = self._build_llm_config(request)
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
        runtime_user_message = {
            "role": "user",
            "content": self._inject_user_message(
                request.message,
                prompt.user_message_injections,
            ),
        }
        interaction_messages: list[dict[str, Any]] = [
            {"role": "user", "content": request.message}
        ]
        current_branch_tip = (
            request.branch_tip
            if request.branch_tip is not None
            else history_store.active_branch
        )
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
        plan_path = session_dir / "PLAN.yaml"
        if mode == "executing" and plan_path.exists():
            plan_progress_tracker = PlanProgressTracker(
                plan_yaml_path=plan_path,
                profile=self._plan_progress_profile,
                event_handler=handler,
                session_id=request.session_id,
                llm_factory=self._build_tracker_llm,
                history_store=history_store,
                trace_context=tracing_headers,
            )

        def _record_interaction_message(message: dict[str, Any]) -> str:
            interaction_messages.append(dict(message))
            return _persist_runtime_entry(
                history_store,
                message,
                current_branch_tip_ref=current_branch_tip_ref,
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
                        metadata={"mode": mode, "model": llm_config.model},
                    )
                except Exception:
                    pass

            loop_result = await agent_loop(
                llm=self._llm,
                llm_config=llm_config,
                system_prompt=prompt.system_prompt,
                history=[*llm_history, runtime_user_message],
                tool_specs=tool_specs,
                call_tool=scoped_registry.call_tool,
                resolve_tool_name=scoped_registry.resolve_from_llm,
                context=ToolCallContext(
                    session_id=request.session_id,
                    loop_name="root",
                    cwd=str(session_dir),
                    trace_context=tracing_headers,
                    event_handler=handler,
                    mode=mode,
                    drain_background_tasks=(
                        self._background_task_drainer(request.session_id)
                        if self._background_task_drainer is not None
                        else None
                    ),
                    on_background_task_completed=self._on_bg_complete,
                ),
                allowed_tools=loop_params["allowed_tools"],
                pause_on_tools=loop_params["pause_on_tools"],
                max_turns=loop_params["max_turns"],
                tool_approval=self._tool_approval,
                event_handler=handler,
                on_entry=_record_interaction_message,
                plan_progress_tracker=plan_progress_tracker,
                tracing_provider=self._tracing_provider,
            )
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

        duration_ms = int((time.monotonic() - started) * 1000)
        paused = loop_result.pause_tool is not None
        self._session_manager.index.update_status(
            request.session_id,
            SessionStatus.WAITING_FOR_INPUT if paused else SessionStatus.COMPLETED,
        )
        status = "paused" if paused else "completed"
        end_payload: dict[str, Any] = {
            "status": status,
            "duration_ms": duration_ms,
        }
        if loop_result.pause_tool:
            pause_tool_name = loop_result.pause_tool.get("name")
            if pause_tool_name:
                end_payload["pause_tool"] = str(pause_tool_name)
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
            mode=mode,
            model=llm_config.model,
            turns_used=loop_result.turns_used,
            finish_reason=loop_result.finish_reason,
            pause_tool=loop_result.pause_tool,
            stable_prefix_length=prompt.stable_prefix_length,
            system_prompt=prompt.system_prompt,
            user_message_injections=prompt.user_message_injections,
            interaction_messages=tuple(interaction_messages),
            trace_context=dict(tracing_headers) if tracing_headers else None,
        )

    def _build_prompt(
        self,
        *,
        session_id: str,
        message: Any,
        mode: str,
        branch_tip: str | None,
        session_user_id: str | None,
        session_dir: Any,
        tools: list[Any],
        current_skill: str | None = None,
    ) -> tuple[PromptBuildResult, InjectionResult | None]:
        session_info = self._session_manager.index.get(session_id)
        skill_editor_guidance_layer = None
        if session_info is not None and is_skill_editor_entry_type(session_info.entry_type):
            skill_editor_guidance = self._prompt_builder.build_skill_editor_guidance(
                session_info.entry_type
            )
            skill_editor_guidance_layer = self._prompt_builder.layer(
                "skill_editor_guidance",
                skill_editor_guidance,
            )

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
            self._skill_registry.auto_search(message, session_dir=session_dir)
            if self._skill_registry is not None
            else []
        )
        remote_auto_search = [item for item in auto_search_results if not item.local]
        del branch_tip
        prompt = self._prompt_builder.build(
            base_prompt=DEFAULT_BASE_PROMPT,
            tool_guidance=self._prompt_builder.build_tool_guidance(tools),
            skills=self._prompt_builder.build_skills_prompt(session_skills),
            memory=memories_text,
            mode_constraint=self._prompt_builder.build_mode_constraint(mode),
            date_reminder=self._prompt_builder.build_date_reminder(),
            auto_search=self._prompt_builder.build_auto_search_prompt(remote_auto_search),
            extra_layers=[skill_editor_guidance_layer],
        )
        return prompt, injection_result

    def _build_llm_config(self, request: ChatRequest) -> LLMRequestConfig:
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
            model=request.model_override or session_config.model or self._llm.default_model,
            enable_thinking=enable_thinking,
        )

    @staticmethod
    def _inject_user_message(message: Any, injections: tuple[str, ...]) -> Any:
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
    def _message_preview(message: Any) -> str:
        if isinstance(message, str):
            return message
        if isinstance(message, list):
            parts: list[str] = []
            for item in message:
                if isinstance(item, dict) and item.get("type") == "text":
                    parts.append(str(item.get("text", "")))
            return " ".join(part for part in parts if part).strip()
        return str(message)
