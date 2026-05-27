"""Chat orchestration for host services."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.hooks import (
    HookRunner,
    LlmRequestHook,
    LlmRequestHookInput,
    LlmRequestHookOutput,
    copy_messages,
)
from blade_agent.core.protocols.execution import EnvResolver
from blade_agent.core.protocols.llm import LLMClient
from blade_agent.core.protocols.tracing import TracingProvider
from blade_agent.core.protocols.tool_host import ToolApproval
from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import (
    LLMRequestConfig,
    ToolCallContext,
)
from blade_agent.core.tracing import TracingLLMClient, build_trace_headers

from ..llm import ContextLengthExceeded, OpenAICompatLLMClient
from ..sessions.compaction import CompactionSkipped
from ..memory import (
    InjectionResult,
    MemoryInjectionCoordinator,
    MemoryService,
    MemoryStore,
    detect_latest_skill_for_injection,
)
from ..paths import to_display_cwd
from ..sessions import (
    ContextBuilder,
    ModeId,
    ModeManager,
    ModeSpec,
    SessionManager,
    SessionStatus,
    SessionTemplate,
    TEMPLATES,
    TemplateId,
)
from ..sessions.templates import DEFAULT_TEMPLATE
from ..skills import SkillRegistry
from ..solutions import BizRole, Solution, SolutionRegistry, compile_template, resolve_for_db
from ..tool_approval import AutoApproveToolApproval
from ..tool_host import (
    MutableLoopToolRegistry,
    ToolConflictError,
    ToolRegistry,
    ensure_mcp_providers_for_session_skills,
)
from ..tool_host.mcp import discover_mcp_provider_names_for_session_skills, narrow_mode_registry_to_session_mcp
from .chat_compaction import (
    CompactionTaskState,
    _bind_event_handler,
    cancel_compaction_task,
    maybe_run_auto_compaction,
    run_forced_retry_compaction,
    run_manual_compaction,
)
from .chat_history import (
    _emit_and_persist_tool_bridge,
    _emit_and_persist_tool_ui,
    _inject_image_attachments,
    _persist_runtime_entry,
    normalize_runtime_entry_in_place,
)
from .chat_types import ChatRequest, ChatResult
from .headless_setup import (
    HEADLESS_TERMINAL_TOOLS,
    build_headless_end_result,
    build_headless_exception_result,
    build_headless_tool_filter,
    evaluate_headless_outcome,
    inject_submit_result_tool,
    make_no_tool_call_retry,
)
from .plan_progress import PlanProgressTracker
from .port_context import build_sandbox_port_mappings as build_ports
from .prompt import DEFAULT_BASE_PROMPT, DEFAULT_NO_SKILL_BASE_PROMPT, PromptBuildResult, PromptBuilder
from .tool_registry_setup import build_mode_tool_registry as _build_mode_tool_registry
from .tool_registry_setup import is_skill_tool_runtime as _is_skill_tool_runtime

logger = logging.getLogger(__name__)


_MODE_MAX_TURNS_DEFAULT = int(ModeSpec.__dataclass_fields__["max_turns"].default)


@dataclass(slots=True)
class _CompressLlmRequestHook:
    compactor: Any
    session_id: str
    history_store: Any
    context_builder: Any
    current_branch_tip_ref: list[str | None]
    current_turn_start_entry_id: str | None

    async def prepare_llm_request(
        self,
        request: LlmRequestHookInput,
    ) -> LlmRequestHookOutput | None:
        branch_tip = _latest_branch_tip(self.history_store, self.current_branch_tip_ref[0])
        self.current_branch_tip_ref[0] = branch_tip

        archive_large_tool_results = getattr(self.compactor, "archive_large_tool_results", None)
        if not callable(archive_large_tool_results):
            return None
        context_entries = self.context_builder.build_llm_context_entries(branch_tip=branch_tip)
        current_turn_entries = _entries_since(context_entries, self.current_turn_start_entry_id)
        if not current_turn_entries:
            return None
        try:
            _bind_event_handler(self.compactor, request.context._event_handler)
            result = archive_large_tool_results(
                session_id=self.session_id,
                branch_tip=branch_tip,
                context_entries=current_turn_entries,
                trigger="auto",
            )
        except CompactionSkipped:
            return None
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception(
                "LLM request hook failed for session %s",
                self.session_id,
            )
            return None
        if result is None:
            return None
        self.current_branch_tip_ref[0] = result.new_branch_tip
        prepared_history = self.context_builder.build_llm_context(
            branch_tip=result.new_branch_tip
        )
        system_messages = [
            message for message in request.messages if message.get("role") == "system"
        ]
        return LlmRequestHookOutput(
            messages=[
                *copy_messages(system_messages),
                *copy_messages(prepared_history),
            ],
        )


# ---------------------------------------------------------------------------
# MCP mid-turn 注入 hook
# ---------------------------------------------------------------------------

# GetSkillContent / Agent / RunSkillTool 调用时使用的 skill_id 参数名映射
_SKILL_LOAD_TOOL_KEYS: dict[str, list[str]] = {
    "Agent": ["skill_id"],
    "GetSkillContent": ["skill_name", "skill_id"],
    "RunSkillTool": ["skill_id"],
}


def _extract_skill_ids_from_messages(messages: list[dict[str, Any]]) -> frozenset[str]:
    """从对话消息中提取所有已加载的 Skill ID（支持有/无命名空间前缀的工具名）。"""
    ids: set[str] = set()
    for msg in messages:
        if msg.get("role") != "assistant":
            continue
        for tc in msg.get("tool_calls", []):
            fn = tc.get("function", {})
            name = str(fn.get("name", ""))
            # 去掉命名空间前缀，例如 "skill:GetSkillContent" → "GetSkillContent"
            base = name.split(":", 1)[-1].strip() if ":" in name else name
            arg_keys = _SKILL_LOAD_TOOL_KEYS.get(base)
            if not arg_keys:
                continue
            try:
                args = json.loads(fn.get("arguments", "{}"))
            except (json.JSONDecodeError, TypeError):
                continue
            for k in arg_keys:
                sid = args.get(k, "")
                if isinstance(sid, str) and sid.strip():
                    ids.add(sid.strip())
    return frozenset(ids)


@dataclass(slots=True)
class _McpInjectionLlmRequestHook:
    """在当前 turn 内首次加载含 MCP 声明的 Skill 后，于下一次 LLM 请求前自动连接
    MCP 并将工具注入 mode_registry，使同一 turn 内即可调用，无需等到下一轮对话。

    注入对 mode_registry 是幂等的：同一 provider 第二次注入时静默跳过。
    """

    skill_registry: SkillRegistry
    global_tool_registry: ToolRegistry
    mode_registry: MutableLoopToolRegistry
    session_workspace: Path | None
    _seen_skill_ids: set[str] = field(default_factory=set)
    _injected_providers: set[str] = field(default_factory=set)

    async def prepare_llm_request(
        self, request: LlmRequestHookInput
    ) -> LlmRequestHookOutput | None:
        new_ids = _extract_skill_ids_from_messages(request.messages) - self._seen_skill_ids
        if not new_ids:
            return None
        self._seen_skill_ids.update(new_ids)

        # 为新 Skill 连接 MCP（幂等：已注册 provider 会跳过）
        await ensure_mcp_providers_for_session_skills(
            skill_registry=self.skill_registry,
            tool_registry=self.global_tool_registry,
            primary_skill_id=None,
            bound_skill_id=None,
            extra_skill_ids=list(new_ids),
            session_workspace=self.session_workspace,
        )

        # 将 global registry 中新增的 MCP provider 工具注入 mode_registry
        for provider_name in self.global_tool_registry.mcp_provider_names():
            if provider_name in self._injected_providers:
                continue
            entries = self.global_tool_registry.provider_as_dynamic_entries(provider_name)
            if not entries:
                continue
            try:
                self.mode_registry.load_dynamic_tools(entries)
                logger.debug(
                    "MCP 工具已注入 mode_registry provider=%s count=%d", provider_name, len(entries)
                )
            except ToolConflictError:
                pass
            # 无论注入是否冲突，记录已尝试，避免后续循环重复
            self._injected_providers.add(provider_name)

        return None


def _latest_branch_tip(history_store: Any, branch_tip: str | None) -> str | None:
    active_branch = getattr(history_store, "active_branch", None)
    if isinstance(active_branch, str) and active_branch:
        return active_branch
    return branch_tip


def _entries_since(
    entries: list[dict[str, Any]],
    start_entry_id: str | None,
) -> list[dict[str, Any]]:
    if start_entry_id is None:
        return []
    for index, entry in enumerate(entries):
        if entry.get("id") == start_entry_id:
            return entries[index:]
    return []


async def _compact_history_before_turn(
    *,
    compactor: Any,
    session_id: str,
    branch_tip: str | None,
    history_store: Any,
    context_builder: Any,
    event_handler: EventHandler | None,
) -> str | None:
    messages = context_builder.build_llm_context(branch_tip=branch_tip)
    history_entries = history_store.entries(branch_tip=branch_tip)
    if not compactor.should_run(messages, history_entries=history_entries):
        return None
    try:
        _bind_event_handler(compactor, event_handler)
        result = await compactor.run(
            session_id=session_id,
            branch_tip=branch_tip,
            cancel_event=asyncio.Event(),
            trigger="auto",
        )
    except CompactionSkipped:
        return None
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.exception(
            "failed to compact history before chat turn for session %s",
            session_id,
        )
        return None
    return result.new_branch_tip


def _replace_current_user_content(
    messages: list[dict[str, Any]],
    *,
    runtime_user_message: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    if runtime_user_message is None:
        return copy_messages(messages)
    replaced = copy_messages(messages)
    runtime_content = runtime_user_message.get("content")
    for index in range(len(replaced) - 1, -1, -1):
        message = replaced[index]
        if message.get("role") == "user" and message.get("content") == runtime_content:
            replaced[index] = dict(runtime_user_message)
            return replaced
    replaced.append(dict(runtime_user_message))
    return replaced


def _message_text_for_memory(message: Any) -> str:
    if isinstance(message, str):
        return message
    if isinstance(message, list):
        parts: list[str] = []
        for item in message:
            if isinstance(item, dict):
                value = item.get("text") or item.get("content")
                if isinstance(value, str):
                    parts.append(value)
        return "\n".join(parts)
    if isinstance(message, dict):
        value = message.get("text") or message.get("content")
        return value if isinstance(value, str) else ""
    return str(message or "")


class ChatOrchestrator:
    def __init__(
        self,
        *,
        llm: LLMClient,
        session_manager: SessionManager,
        tool_registry: ToolRegistry,
        prompt_builder: PromptBuilder | None = None,
        skill_registry: SkillRegistry | None = None,
        solution_registry: SolutionRegistry | None = None,
        memory_store: MemoryStore | None = None,
        memory_service: MemoryService | None = None,
        tool_approval: ToolApproval | None = None,
        default_enable_thinking: bool | None = None,
        default_max_turns: int = 300,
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
        env_resolver: EnvResolver | None = None,
        sandbox_agents_md_resolver: Callable[[str], Awaitable[str | None]] | None = None,
        session_access_host_resolver: Callable[[str], Any | None] | None = None,
    ) -> None:
        self._llm = llm
        self._session_manager = session_manager
        self._tool_registry = tool_registry
        self._prompt_builder = prompt_builder or PromptBuilder()
        self._skill_registry = skill_registry
        self._solution_registry = solution_registry
        self._memory_store = memory_store
        self._memory_service = memory_service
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
        # 保证同一时刻只有一个 tracing flush 线程在跑：flush() 在 Langfuse
        # 不可达时会无限阻塞，限制为单线程可避免线程数无界增长。
        self._tracing_flush_lock = threading.Lock()
        self._sandbox_enabled = sandbox_enabled
        self._compactor_factory = compactor_factory
        self._compaction_enabled = compaction_enabled
        self._env_resolver = env_resolver
        self._sandbox_agents_md_resolver = sandbox_agents_md_resolver
        self._session_access_host_resolver = session_access_host_resolver
        self._running_tasks: dict[str, asyncio.Task[ChatResult]] = {}
        self._compaction_tasks: dict[str, CompactionTaskState] = {}
        self._paused_root_dynamic_tools: dict[str, tuple[Any, ...]] = {}

    @property
    def running_tasks(self) -> dict[str, asyncio.Task[ChatResult]]:
        return self._running_tasks

    def set_event_handler(self, event_handler: EventHandler | None) -> None:
        self._event_handler = event_handler

    def set_session_access_host_resolver(self, resolver: Callable[[str], Any | None] | None) -> None:
        self._session_access_host_resolver = resolver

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
        context_builder = ContextBuilder(history_store)
        # 持久 session 时容器挂的是 user 级共享 workspace，tool 的 cwd 必须用同一 resolver；
        # 否则 BashToolProvider 解析出来的默认 cwd 在 sandbox runtime root 外面，
        # 第一条 Bash/BgBash 命令会被 sandbox 拒绝。
        user_workspace = self._session_manager.sandbox_workspace_for_session(request.session_id)
        resolved = resolve_for_db(
            solution_id=getattr(session_info, "solution_id", None),
            template_id=getattr(session_info, "template_id", None),
        )
        resolved_kind = resolved.kind
        resolved_id = resolved.id
        template: SessionTemplate | None = None
        solution: Solution | None = None
        prompt_biz_role_id: str | None = getattr(session_info, "biz_role_id", None)
        if resolved_kind == "solution":
            if self._solution_registry is None:
                if resolved_id == TemplateId.DEFAULT.value:
                    template = DEFAULT_TEMPLATE
                else:
                    raise ValueError("solution registry is not configured")
            else:
                solution = self._solution_registry.get(resolved_id)
                solution = self._apply_session_setup_snapshot(request.session_id, solution)
        else:
            template = (
                DEFAULT_TEMPLATE
                if resolved_id == TemplateId.DEFAULT.value
                else TEMPLATES[TemplateId(resolved_id)]
            )
            virtual_solution, virtual_biz_role_id = self._build_virtual_solution_from_session_setup_snapshot(
                request.session_id
            )
            if virtual_solution is not None:
                solution = virtual_solution
                if virtual_biz_role_id:
                    prompt_biz_role_id = virtual_biz_role_id
        mode_manager: ModeManager = self._session_manager.mode_manager
        mode_id = mode_manager.get_mode(
            history_store,
            branch_tip=request.branch_tip,
        )
        if request.headless:
            mode_id = ModeId.EXECUTING
        mode = mode_manager.get_spec(mode_id)

        paused_dynamic_tools = self._paused_root_dynamic_tools.get(request.session_id, ())

        current_branch_tip = (
            request.branch_tip
            if request.branch_tip is not None
            else history_store.active_branch
        )
        llm_history = context_builder.build_llm_context(branch_tip=current_branch_tip)

        skill_hint_for_mcp = detect_latest_skill_for_injection(llm_history)
        allowed_mcp_providers: frozenset[str] = frozenset()
        if self._skill_registry is not None:
            allowed_mcp_providers = discover_mcp_provider_names_for_session_skills(
                skill_registry=self._skill_registry,
                primary_skill_id=getattr(session_info, "primary_skill_id", None),
                bound_skill_id=getattr(session_info, "bound_skill_id", None),
                extra_skill_ids=(skill_hint_for_mcp,) if skill_hint_for_mcp else (),
                session_workspace=user_workspace,
            )
            await ensure_mcp_providers_for_session_skills(
                skill_registry=self._skill_registry,
                tool_registry=self._tool_registry,
                primary_skill_id=getattr(session_info, "primary_skill_id", None),
                bound_skill_id=getattr(session_info, "bound_skill_id", None),
                extra_skill_ids=(skill_hint_for_mcp,) if skill_hint_for_mcp else (),
                session_workspace=user_workspace,
            )

        effective_tool_filter = mode.tool_filter
        if request.headless:
            effective_tool_filter = build_headless_tool_filter(mode.tool_filter)

        mode_registry = _build_mode_tool_registry(
            self._tool_registry,
            effective_tool_filter,
            skill_tools_enabled=solution.skill_tools_enabled if solution is not None else True,
            disable_tools=getattr(session_info, "disable_tools", ()),
        )
        mode_registry = narrow_mode_registry_to_session_mcp(
            mode_registry,
            global_registry=self._tool_registry,
            allowed_mcp_providers=allowed_mcp_providers,
        )
        if request.headless:
            inject_submit_result_tool(mode_registry, request.output_schema)
        if paused_dynamic_tools:
            entries_to_load = (
                [
                    entry
                    for entry in paused_dynamic_tools
                    if not _is_skill_tool_runtime(getattr(entry, "runtime_name", ""))
                ]
                if solution is not None and not solution.skill_tools_enabled
                else list(paused_dynamic_tools)
            )
            if entries_to_load:
                mode_registry.load_dynamic_tools(entries_to_load)
        effective_max_turns = self._resolve_max_turns(mode)
        # 该变量未使用
        # tool_specs = mode_registry.to_llm_schema()
        available_tools = mode_registry.list_tools()
        compactor = (
            self._compactor_factory(
                request.session_id,
                history_store=history_store,
                context_builder=context_builder,
            )
            if self._compactor_factory is not None
            else None
        )
        if compactor is not None:
            compacted_tip = await _compact_history_before_turn(
                compactor=compactor,
                session_id=request.session_id,
                branch_tip=current_branch_tip,
                history_store=history_store,
                context_builder=context_builder,
                event_handler=handler,
            )
            if compacted_tip is not None:
                current_branch_tip = compacted_tip
                llm_history = context_builder.build_llm_context(branch_tip=current_branch_tip)

        # Detect current skill from history for memory injection
        current_skill: str | None = None
        memory_enabled = bool(getattr(session_info, "memory_enabled", True))
        if memory_enabled and self._memory_store is not None:
            current_skill = detect_latest_skill_for_injection(llm_history)
        sandbox_agents_md = (
            await self._sandbox_agents_md_resolver(session_info.id)
            if self._sandbox_agents_md_resolver is not None
            else None
        )
        prompt, injection_result = self._build_prompt(
            message=request.message,
            template=template,
            solution=solution,
            biz_role_id=prompt_biz_role_id,
            session_id=session_info.id,
            mode=mode,
            session_user_id=session_info.user_id,
            session_dir=user_workspace,
            tools=available_tools,
            current_skill=current_skill,
            memory_enabled=memory_enabled,
            registry_token=request.registry_token,
            skill_tools_enabled=solution.skill_tools_enabled if solution is not None else True,
            sandbox_agents_md=sandbox_agents_md,
            headless=request.headless,
            output_schema=request.output_schema,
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
        # trace headers 始终注入：PayloadLoggingLLMClient（无论是否启用 tracing
        # provider）都靠 X-Trace-Session-Id 提取 session_id 来落盘 debug log。
        # 装饰器链内部会把 trace header 在 outbound 时 strip 掉，不会泄漏到 LLM provider。
        tracing_headers = build_trace_headers(request.session_id, chat_run_id, "root")
        existing_headers = dict(llm_config.extra_headers or {})
        existing_headers.update(tracing_headers)
        llm_config = llm_config.with_extra_headers(existing_headers)

        # 评测可观测性 + 用量统计：主 agent (agent_id=main) 的主对话调用
        from ..eval_headers import ROOT_AGENT_ID, merge_eval_headers
        llm_config = llm_config.with_extra_headers(
            merge_eval_headers(
                llm_config.extra_headers,
                request.session_id,
                agent_id=ROOT_AGENT_ID,
                agent_kind="main",
                call_role="main",
                user_id=session_info.user_id,
            )
        )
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
        current_turn_start_entry_id: str | None = None
        if request.message is not None:
            stored_user_message = dict(runtime_user_message or {})
            stored_user_message["_display_content"] = request.message
            current_turn_start_entry_id = history_store.append(
                {
                    "kind": "message",
                    "loop_name": "root",
                    "message": stored_user_message,
                },
                branch_tip=current_branch_tip,
            )
            current_branch_tip = current_turn_start_entry_id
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
            normalized = normalize_runtime_entry_in_place(entry)
            entry_payload = dict(normalized.entry)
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
            if normalized.turn_id:
                payload["id"] = normalized.turn_id
            entry_id = _persist_runtime_entry(
                history_store,
                payload,
                current_branch_tip_ref=current_branch_tip_ref,
            )
            if normalized.ui is not None:
                _emit_and_persist_tool_ui(
                    entry_payload,
                    normalized.ui,
                    history_store=history_store,
                    current_branch_tip_ref=current_branch_tip_ref,
                    session_id=request.session_id,
                    event_handler=handler,
                    loop_name=loop_name,
                )
            if normalized.bridges:
                _emit_and_persist_tool_bridge(
                    entry_payload,
                    list(normalized.bridges),
                    history_store=history_store,
                    current_branch_tip_ref=current_branch_tip_ref,
                    session_id=request.session_id,
                    event_handler=handler,
                    loop_name=loop_name,
                )
            return entry_id

        on_no_tool_call = make_no_tool_call_retry() if request.headless else None

        async def _call_agent_loop(history: list[dict[str, Any]]) -> Any:
            llm_request_hooks: list[LlmRequestHook] = []
            if compactor is not None:
                llm_request_hooks.append(
                    _CompressLlmRequestHook(
                        compactor=compactor,
                        session_id=request.session_id,
                        history_store=history_store,
                        context_builder=context_builder,
                        current_branch_tip_ref=current_branch_tip_ref,
                        current_turn_start_entry_id=current_turn_start_entry_id,
                    )
                )
            if self._skill_registry is not None:
                llm_request_hooks.append(
                    _McpInjectionLlmRequestHook(
                        skill_registry=self._skill_registry,
                        global_tool_registry=self._tool_registry,
                        mode_registry=mode_registry,
                        session_workspace=user_workspace,
                    )
                )
            hook_runner = (
                HookRunner([], llm_request_hooks=llm_request_hooks)
                if llm_request_hooks
                else None
            )

            return await agent_loop(
                llm=self._llm,
                llm_config=llm_config,
                system_prompt=prompt.system_prompt,
                history=history,
                get_tool_specs=mode_registry.to_llm_schema,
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
                pause_on_tools=set() if request.headless else set(mode.pause_on_tools) or None,
                terminal_tools=HEADLESS_TERMINAL_TOOLS if request.headless else None,
                max_turns=effective_max_turns,
                tool_approval=(
                    AutoApproveToolApproval()
                    if request.headless
                    else request.tool_approval_override or self._tool_approval
                ),
                hook_runner=hook_runner,
                event_handler=handler,
                on_entry=_record_interaction_message,
                on_no_tool_call=on_no_tool_call,
                plan_progress_tracker=plan_progress_tracker,
                tracing_provider=self._tracing_provider,
                suppress_llm_error=lambda exc: isinstance(exc, ContextLengthExceeded),
            )

        started = time.monotonic()
        tracker_registered = False

        def _finish_tracing(status: str, duration_ms: int) -> None:
            provider = self._tracing_provider
            if provider is None:
                return
            # on_chat_end 只做内存里的 span 收尾，不阻塞，可留在事件循环线程。
            try:
                provider.on_chat_end(
                    session_id=request.session_id,
                    chat_run_id=chat_run_id,
                    loop_name="root",
                    metadata={"status": status, "duration_ms": duration_ms},
                )
            except Exception:
                logger.warning("tracing on_chat_end failed", exc_info=True)
            # flush() 会阻塞到 Langfuse 上传队列清空；Langfuse 不可达时会无限期
            # 阻塞。绝不能在事件循环线程上调用，否则整个服务器停止响应。
            # 改为后台 daemon 线程，并用非阻塞锁保证同一时刻最多一个 flush，
            # 避免 Langfuse 长期不可用时线程数无界增长。
            def _flush_in_background() -> None:
                if not self._tracing_flush_lock.acquire(blocking=False):
                    return
                try:
                    provider.flush()
                except Exception:
                    logger.warning("tracing flush failed", exc_info=True)
                finally:
                    self._tracing_flush_lock.release()

            # tracing 一律 fail-open：线程创建本身也可能失败（资源耗尽、
            # 解释器关闭期），不能让它把一个已完成的 chat 拖成失败、或盖掉
            # 原本的异常路径。
            try:
                threading.Thread(
                    target=_flush_in_background,
                    name="tracing-flush",
                    daemon=True,
                ).start()
            except Exception:
                logger.warning("tracing flush thread start failed", exc_info=True)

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
                    retry_branch_tip_input = _latest_branch_tip(
                        history_store,
                        current_branch_tip_ref[0],
                    )
                    retry_branch_tip = await run_forced_retry_compaction(
                        compactor=compactor,
                        session_id=request.session_id,
                        branch_tip=retry_branch_tip_input,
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
                try:
                    retry_history = context_builder.build_llm_context(branch_tip=retry_branch_tip)
                    retry_history = _replace_current_user_content(
                        retry_history,
                        runtime_user_message=runtime_user_message,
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
            failed_end_payload: dict[str, Any] = {
                "status": "failed",
                "duration_ms": duration_ms,
            }
            if request.headless:
                failed_end_payload["result"] = build_headless_exception_result(
                    error=exc,
                    output_schema=request.output_schema,
                )
            emit(
                handler,
                "chat:end",
                request.session_id,
                **failed_end_payload,
            )
            _finish_tracing("failed", duration_ms)
            raise
        finally:
            if tracker_registered and self._set_plan_tracker is not None:
                self._set_plan_tracker(request.session_id, None)

        duration_ms = int((time.monotonic() - started) * 1000)
        paused = loop_result.pause_tool is not None
        if paused:
            dynamic_snapshot = getattr(mode_registry, "dynamic_tool_entries", None)
            dynamic_entries = (
                tuple(dynamic_snapshot())
                if callable(dynamic_snapshot)
                else ()
            )
            if dynamic_entries:
                self._paused_root_dynamic_tools[request.session_id] = dynamic_entries
            else:
                self._paused_root_dynamic_tools.pop(request.session_id, None)
        else:
            self._paused_root_dynamic_tools.pop(request.session_id, None)
        headless_outcome = evaluate_headless_outcome(
            headless=request.headless,
            loop_result=loop_result,
            paused=paused,
        )
        if headless_outcome.empty_output:
            diagnostic = (
                "LLM 返回空响应（无文本、无工具调用）。请检查 LLM 服务是否可用、"
                f"模型 {llm_config.model} 是否正确，或查看服务端日志。"
            )
            logger.error("agent_loop returned empty output for session %s: %s", request.session_id, diagnostic)
            emit(handler, "system:error", request.session_id, message=diagnostic)
            self._session_manager.index.update_status(request.session_id, SessionStatus.FAILED)
        elif headless_outcome.missing_result or headless_outcome.delivered_error:
            self._session_manager.index.update_status(request.session_id, SessionStatus.FAILED)
        else:
            self._session_manager.index.update_status(
                request.session_id,
                SessionStatus.WAITING_FOR_INPUT if paused else SessionStatus.COMPLETED,
            )
        status = (
            "failed"
            if (
                headless_outcome.empty_output
                or headless_outcome.missing_result
                or headless_outcome.delivered_error
            )
            else ("paused" if paused else "completed")
        )
        end_payload: dict[str, Any] = {
            "status": status,
            "duration_ms": duration_ms,
            "finish_reason": loop_result.finish_reason,
        }
        structured_result: dict[str, Any] | None = None
        if request.headless:
            structured_result = build_headless_end_result(
                loop_result=loop_result,
                output_schema=request.output_schema,
                empty_output=headless_outcome.empty_output,
                diagnostic=diagnostic if headless_outcome.empty_output else None,
            )
            end_payload["result"] = structured_result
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
        if not paused and not headless_outcome.empty_output:
            async def _run_exit_auto_compaction() -> None:
                try:
                    await maybe_run_auto_compaction(
                        compactor=compactor,
                        session_id=request.session_id,
                        branch_tip=current_branch_tip_ref[0],
                        history_store=history_store,
                        context_builder=context_builder,
                        phase="exit",
                        event_handler=handler,
                    )
                except asyncio.CancelledError:
                    raise
                except Exception:
                    logger.exception(
                        "auto compaction failed after chat:end for session %s",
                        request.session_id,
                    )

            asyncio.create_task(
                _run_exit_auto_compaction(),
                name=f"auto-compact-exit:{request.session_id}",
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
            structured_result=structured_result,
        )

    def _build_prompt(
        self,
        *,
        message: Any | None,
        template: SessionTemplate | None,
        solution: Solution | None,
        session_id: str,
        biz_role_id: str | None = None,
        mode: ModeSpec,
        session_user_id: str | None,
        session_dir: Any,
        tools: list[Any],
        current_skill: str | None = None,
        memory_enabled: bool = True,
        registry_token: str | None = None,
        skill_tools_enabled: bool = True,
        sandbox_agents_md: str | None = None,
        headless: bool = False,
        output_schema: dict[str, Any] | None = None,
    ) -> tuple[PromptBuildResult, InjectionResult | None]:
        memories_text = ""
        injection_result: InjectionResult | None = None
        if memory_enabled and self._memory_store is not None:
            coordinator = MemoryInjectionCoordinator(self._memory_store, self._memory_service)
            biz_role_owner = (
                f"solution:{solution.id}/biz_role:{biz_role_id}"
                if solution is not None and biz_role_id
                else None
            )
            injection_result = coordinator.inject_for_chat(
                user_id=session_user_id,
                query=_message_text_for_memory(message),
                biz_role_owner=biz_role_owner,
            )
            memories_text = injection_result["text"]

        session_skills = (
            self._skill_registry.get_session_skills(session_dir)
            if self._skill_registry is not None and skill_tools_enabled
            else []
        )
        auto_search_results = (
            self._skill_registry.auto_search(
                message, session_dir=session_dir, registry_token=registry_token,
            )
            if self._skill_registry is not None and message is not None and solution is None
            else []
        )
        remote_auto_search = [item for item in auto_search_results if not item.local]
        cwd_display = to_display_cwd(
            session_dir,
            sandbox_enabled=self._sandbox_enabled,
        )
        # 仅暴露 Bash 作用域的变量名（global 桶 + 会话 runtime_env）；
        # skill 桶的 key 不暴露——LLM 不编写 skill 代码，无需知道。
        available_env_keys: list[str] = []
        if self._env_resolver is not None:
            try:
                available_env_keys = list(self._env_resolver(session_id, None).keys())
            except Exception:
                logger.warning("env resolver failed while building prompt", exc_info=True)
        resolver = self._session_access_host_resolver
        sandbox_ports = build_ports(self._session_manager, session_id, resolver)
        prompt = self._prompt_builder.build_prompt(
            template=template,
            solution=solution,
            biz_role_id=biz_role_id,
            session_id=session_id,
            user_id=session_user_id,
            mode=mode,
            base_prompt=DEFAULT_BASE_PROMPT if skill_tools_enabled else DEFAULT_NO_SKILL_BASE_PROMPT,
            tools=tools,
            skills=session_skills,
            memory=memories_text,
            auto_search_skills=remote_auto_search,
            cwd=cwd_display,
            user_workspace=Path(session_dir),
            sandbox_enabled=self._sandbox_enabled,
            compaction_enabled=self._compaction_enabled,
            available_env_keys=available_env_keys,
            sandbox_agents_md=sandbox_agents_md,
            sandbox_ports=sandbox_ports,
            headless=headless,
            output_schema=output_schema,
        )
        return prompt, injection_result

    def _build_virtual_solution_from_session_setup_snapshot(
        self,
        session_id: str,
    ) -> tuple[Solution | None, str | None]:
        snapshot = self._session_manager.read_session_setup_snapshot(session_id)
        if not isinstance(snapshot, dict):
            return None, None
        prompt_source = snapshot.get("prompt_source")
        if not isinstance(prompt_source, str) or not prompt_source.strip():
            return None, None
        if not bool(snapshot.get("virtual_solution")):
            return None, None
        solution_id = str(snapshot.get("solution_id") or "prod_agent").strip() or "prod_agent"
        biz_role_id = str(snapshot.get("biz_role_id") or "default").strip() or "default"
        biz_role_name = str(snapshot.get("biz_role_name") or biz_role_id).strip() or biz_role_id
        setup_dir_value = snapshot.get("role_setup_dir")
        setup_dir = Path(setup_dir_value) if isinstance(setup_dir_value, str) else Path(".")
        role = BizRole(
            id=biz_role_id,
            name=biz_role_name,
            setup_dir=setup_dir,
            compiled_template=compile_template(
                prompt_source,
                name=f"session:{session_id}:virtual-setup",
            ),
        )
        solution = Solution(
            id=solution_id,
            name=solution_id,
            version="prod-agent",
            layout_type="default",
            source_dir=setup_dir,
            compiled_template=role.compiled_template,
            roles=(role,),
        )
        return solution, biz_role_id

    def _apply_session_setup_snapshot(self, session_id: str, solution: Solution) -> Solution:
        snapshot = self._session_manager.read_session_setup_snapshot(session_id)
        if not isinstance(snapshot, dict) or snapshot.get("solution_id") != solution.id:
            return solution
        biz_role_id = snapshot.get("biz_role_id")
        prompt_source = snapshot.get("prompt_source")
        if not isinstance(biz_role_id, str) or not isinstance(prompt_source, str):
            return solution
        setup_dir_value = snapshot.get("role_setup_dir")
        setup_dir = Path(setup_dir_value) if isinstance(setup_dir_value, str) else solution.source_dir
        role = BizRole(
            id=biz_role_id,
            name=str(snapshot.get("biz_role_name") or biz_role_id),
            version=str(snapshot.get("biz_role_version") or ""),
            setup_dir=setup_dir,
            layout_type=str(snapshot.get("layout_type")) if isinstance(snapshot.get("layout_type"), str) else None,
            initial_mode=str(snapshot.get("initial_mode")) if isinstance(snapshot.get("initial_mode"), str) else None,
            initial_message=(
                str(snapshot.get("initial_message"))
                if isinstance(snapshot.get("initial_message"), str)
                else None
            ),
            compiled_template=compile_template(
                prompt_source,
                name=f"session:{session_id}:setup",
            ),
        )
        return replace(solution, roles=(role,))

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
