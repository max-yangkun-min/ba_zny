"""Chat orchestration for host services."""

from __future__ import annotations

import asyncio
import contextlib
from dataclasses import dataclass
import inspect
import logging
import re
import threading
import time
import uuid
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.hooks import (
    HookContext,
    HookRunner,
    LlmRequestHook,
)
from blade_agent.core.protocols.execution import EnvResolver
from blade_agent.core.protocols.llm import LLMClient
from blade_agent.core.protocols.tracing import TracingProvider
from blade_agent.core.protocols.tool_host import ToolApproval
from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import (
    ToolCallContext,
)
from blade_agent.core.tracing import TracingLLMClient, build_trace_headers

from .._engine_compaction import resolve_compaction_ratio
from ..llm import ContextLengthExceeded, OpenAICompatLLMClient
from ..knowledge_base import KnowledgeBaseSelection
from ..memory import (
    MemoryInjectionCoordinator,
    MemoryService,
    MemoryStore,
)
from ..paths import with_home_alias
from ..prompting.assembler import load_context_for_snapshot
from ..prompting.builtin.knowledge_base_notes import (
    KNOWLEDGE_BASE_NOTES_ORDER,
    load_knowledge_base_notes,
)
from ..prompting.context_projector import (
    ContextProjector,
    frozen_contexts_from_values,
)
from ..prompting.query import user_query
from ..prompting.diagnostics import (
    assembly_trace_as_dict,
    context_projection_trace_as_dict,
)
from ..prompting.types import (
    AssemblyTrace,
    AssembledContext,
    AssembledPrompt,
    ContextLoadContext,
    ContextServices,
)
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
from ..sessions.channel_context import ChannelContext
from ..skills import SkillRegistry
from ..solutions import (
    Solution,
    SolutionRegistry,
    build_biz_role_owner,
    resolve_for_db,
    solution_ref_manifest_id,
)
from ..tool_approval import AutoApproveToolApproval
from ..tool_host import ToolRegistry
from ..tool_host.session_mcp import load_session_mcp_tools
from ..user_profile import UserProfileProvider, resolve_user_profile_prompt
from .chat_compaction import (
    CompactionTaskState,
    ManualCompactionConflictError,
    cancel_compaction_task,
    maybe_run_auto_compaction,
    run_manual_compaction,
)
from .chat_checkpoints import maybe_snapshot_skill_files
from .run_timing import record_run_timing
from .chat_history import (
    ImageAttachmentPolicy,
    _emit_and_persist_tool_bridge,
    _emit_and_persist_tool_ui,
    _inject_image_attachments,
    _persist_runtime_entry,
    annotate_image_part_indices,
    normalize_runtime_entry_in_place,
    with_persisted_tool_display_names,
)


from .chat_hooks import (
    CompressLlmRequestHook,
    ForcedCompactionContextRehydrator,
    compact_history_before_turn,
)
from .chat_llm_config import build_llm_config
from .chat_messages import (
    message_preview,
    message_text_for_memory,
)
from .chat_retry import CompactionRetryLLMClient
from .chat_solution_setup import (
    apply_session_setup_snapshot,
    build_virtual_solution_from_session_setup_snapshot,
)
from .chat_tracing import finish_chat_tracing
from .chat_types import ChatRequest, ChatResult, WorkspaceRuntimeContext
from .headless_setup import (
    HEADLESS_TERMINAL_TOOLS,
    build_headless_end_result,
    build_headless_exception_result,
    build_headless_tool_filter,
    evaluate_headless_outcome,
    inject_submit_result_tool,
    make_no_tool_call_retry,
)
from .multimodal_policy import build_multimodal_policy_async
from .open_step import open_step
from .plan_progress import PlanProgressTracker
from .port_context import build_access_origin
from .port_context import build_sandbox_port_mappings as build_ports
from .prompt import (
    DEFAULT_BASE_PROMPT,
    DEFAULT_CHILD_AGENT_BASE_PROMPT,
    DEFAULT_NO_SKILL_BASE_PROMPT,
    PromptBuildResult,
    PromptBuilder,
    WorkspaceTreeScanError,
    build_workspace_tree,
)
from .tool_registry_setup import (
    USER_HIDDEN_TODO_TOOL,
    build_mode_tool_registry as _build_mode_tool_registry,
)


def _is_plugin_projected_skill(
    meta: Any,
    session_skill_root: Path,
    trusted_plugin_names: set[str] | frozenset[str] | None = None,
) -> bool:
    """Whether a session Skill belongs to a plugin projection.

    Production callers pass the server-owned plugin inventory.  The marker
    fallback is retained only for isolated legacy callers that do not have a
    session inventory (and is never used by the Engine wiring).
    """
    if getattr(meta, "source_kind", "host") != "host":
        return False
    try:
        relative = Path(meta.md_path).resolve().relative_to(session_skill_root.resolve())
    except (OSError, RuntimeError, ValueError):
        return False
    if not relative.parts:
        return False
    namespace = session_skill_root / relative.parts[0]
    if trusted_plugin_names is not None:
        return relative.parts[0] in trusted_plugin_names
    try:
        return any(namespace.rglob(".plugin-owner"))
    except OSError:
        return False


def _resolve_session_solution(
    *,
    registry: SolutionRegistry,
    solution_id: str,
    local_solution: Solution | None,
) -> Solution:
    # The session resolver is authoritative for Hub and temporary-upload
    # snapshots. Snapshot-only sessions intentionally have no formal ref, so
    # their manifest ID does not have to equal the legacy/default fallback ID.
    if local_solution is not None:
        return local_solution

    return registry.get(solution_id)


logger = logging.getLogger(__name__)
_ERROR_SECRET_RE = re.compile(r"\b(?:sk|pk)-[A-Za-z0-9_-]{8,}\b")


def _user_visible_error(error: Exception) -> str:
    """实时 system:error 与落盘的错误说明用同一段文字，并去掉密钥样式的值。"""
    detail = str(error).strip() or "运行出错，请稍后重试。"
    return _ERROR_SECRET_RE.sub("[redacted]", detail)


async def _rehydrate_after_forced_compaction(
    rehydrator: ForcedCompactionContextRehydrator,
    messages: list[dict[str, Any]],
    event_handler: Any,
) -> list[dict[str, Any]]:
    output = await rehydrator.rehydrate_messages(
        messages,
        event_handler=event_handler,
    )
    return output.messages


_MODE_MAX_TURNS_DEFAULT = int(ModeSpec.__dataclass_fields__["max_turns"].default)


@dataclass(frozen=True, slots=True)
class WorkspaceTreeScan:
    """一次扫描的完整结果。

    收成一个值是必要的：`tree=None` 既可能是"确认工作区为空"，也可能是"根本
    没扫"，分开传就分不出来——空工作区会被当成没扫过，在每个工具往返里重扫一遍。
    """

    tree: str | None
    scan_failed: bool


def _scan_workspace_tree(session_dir: Any) -> WorkspaceTreeScan:
    """扫描一次工作区目录树。

    扫描失败不能当成"工作区为空"：那会让目录树原子返回 Absent，投影器据此追加
    一条 removed，等于告诉模型之前那份目录结构不再适用，而实际上只是挂载短暂
    不可用或权限抖动，下一轮扫描成功后又要重新发布一遍。
    """
    try:
        return WorkspaceTreeScan(build_workspace_tree(Path(session_dir)), False)
    except WorkspaceTreeScanError:
        logger.warning("工作区目录树扫描失败，本轮保留上一版", exc_info=True)
        return WorkspaceTreeScan(None, True)


# AskUser 作答续跑和父级等待子智能体后的续跑都属于同一次逻辑运行：它们必须复用
# 启动时固定的 Context，而不是重新 load。后台唤醒与新的用户任务才是新运行。
_CONTINUATION_START_REASONS = frozenset({"ask-user-resume", "parent-continuation"})


def _reuses_frozen_run_context(load_context: ContextLoadContext) -> bool:
    return load_context.start_reason in _CONTINUATION_START_REASONS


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
        background_task_drainer: Callable[
            [str], Callable[[], list[dict[str, Any]]] | None
        ]
        | None = None,
        pending_user_message_drainer: Callable[[str], Callable[[], list[str]]]
        | None = None,
        on_bg_complete: Callable[[str, dict[str, Any]], None] | None = None,
        set_plan_tracker: Callable[[str, Any | None], None] | None = None,
        tracing_provider: TracingProvider | None = None,
        compactor_factory: Callable[..., Any] | None = None,
        compaction_ratio: float = 0.0,
        env_resolver: EnvResolver | None = None,
        sandbox_agents_md_resolver: Callable[[str], Awaitable[str | None]]
        | None = None,
        builtin_skills: list | None = None,
        builtin_skills_resolver: Callable[[str], list] | None = None,
        session_access_host_resolver: Callable[[str], Any | None] | None = None,
        profile: Any | None = None,
        model_profile_resolver: Callable[[str | None], Any] | None = None,
        session_solution_resolver: Callable[[str], Any | None] | None = None,
        session_llm_factory: Callable[[str, str | None], LLMClient] | None = None,
        workspace_context_resolver: Callable[[str], WorkspaceRuntimeContext]
        | None = None,
        workspace_runtime_rebinder: Callable[[str], bool] | None = None,
        session_skill_root_resolver: Callable[[str], Path] | None = None,
        session_skill_display_root_resolver: Callable[[str], str | Path] | None = None,
        plugin_skill_names_resolver: Callable[[str], set[str]] | None = None,
        pending_plugin_config_resolver: Callable[[str], set[str]] | None = None,
        user_profile_provider: UserProfileProvider | None = None,
        user_profile_subject_resolver: Callable[[str], str | None] | None = None,
        instruction_runtime_resolver: Callable[[str], Any] | None = None,
        display_name_resolver: Callable[[str], str] | None = None,
        hook_runner_factory: Callable[..., HookRunner | None] | None = None,
        pre_chat_hook: Callable[[str], None] | None = None,
        connected_computers_resolver: Callable[[str], str | None] | None = None,
        plugin_mcp_capabilities_resolver: Callable[[str], str | None] | None = None,
        mcp_app_context_resolver: Callable[[str], str | None] | None = None,
        environment_context_resolver: Callable[[str], Sequence[str]] | None = None,
        environment_context_commit: Callable[[str], None] | None = None,
        group_instruction_resolver: Callable[[str], tuple[str, str] | None]
        | None = None,
    ) -> None:
        self._llm = llm
        self._session_llm_factory = session_llm_factory
        self._workspace_context_resolver = workspace_context_resolver
        self._workspace_runtime_rebinder = workspace_runtime_rebinder
        self._session_skill_root_resolver = session_skill_root_resolver
        self._session_skill_display_root_resolver = session_skill_display_root_resolver
        self._plugin_skill_names_resolver = plugin_skill_names_resolver
        self._pending_plugin_config_resolver = pending_plugin_config_resolver
        self._user_profile_provider = user_profile_provider
        self._user_profile_subject_resolver = user_profile_subject_resolver
        self._instruction_runtime_resolver = instruction_runtime_resolver
        self._group_instruction_resolver = group_instruction_resolver
        self._display_name_resolver = display_name_resolver
        # hook_runner_factory(session_id, cwd, llm_request_hooks) → 已安装 hook + 沙盒执行器
        self._hook_runner_factory = hook_runner_factory
        # 每轮开始触发账号资源后台同步(去抖,立即返回)
        self._pre_chat_hook = pre_chat_hook
        self._connected_computers_resolver = connected_computers_resolver
        self._plugin_mcp_capabilities_resolver = plugin_mcp_capabilities_resolver
        self._mcp_app_context_resolver = mcp_app_context_resolver
        self._environment_context_resolver = environment_context_resolver
        self._environment_context_commit = environment_context_commit
        self._environment_context_reset: Callable[[str], None] | None = None

        self._profile = profile
        self._model_profile_resolver = model_profile_resolver
        self._session_manager = session_manager
        self._tool_registry = tool_registry
        self._prompt_builder = prompt_builder or PromptBuilder()
        self._context_projector = ContextProjector()
        self._skill_registry = skill_registry
        self._solution_registry = solution_registry
        # engine._session_local_solutions 的访问入口(create_session 写入的
        # 草稿 solution),优先用它做 session-scoped lookup,绕过 reload 后
        # registry 丢掉草稿的边界。提供方(engine)负责实际状态。
        self._session_solution_resolver = session_solution_resolver
        self._memory_store = memory_store
        self._memory_service = memory_service
        self._tool_approval = tool_approval
        self._default_enable_thinking = default_enable_thinking
        self._default_max_turns = default_max_turns
        self._context_window = context_window
        self._event_handler = event_handler
        self._plan_progress_profile = plan_progress_profile
        self._background_task_drainer = background_task_drainer
        self._pending_user_message_drainer = pending_user_message_drainer
        self._on_bg_complete = on_bg_complete
        self._set_plan_tracker = set_plan_tracker
        self._tracing_provider = tracing_provider
        # 保证同一时刻只有一个 tracing flush 线程在跑：flush() 在 Langfuse
        # 不可达时会无限阻塞，限制为单线程可避免线程数无界增长。
        self._tracing_flush_lock = threading.Lock()
        self._compactor_factory = compactor_factory
        self._global_compaction_ratio = float(compaction_ratio)
        self._env_resolver = env_resolver
        self._sandbox_agents_md_resolver = sandbox_agents_md_resolver
        self._builtin_skills = list(builtin_skills or [])
        self._builtin_skills_resolver = builtin_skills_resolver
        self._session_access_host_resolver = session_access_host_resolver
        self._port_allocator: Callable[[str], Any] | None = None
        self._running_tasks: dict[str, asyncio.Task[ChatResult]] = {}
        self._running_tasks_lock = threading.Lock()
        self._chat_entry_operations: set[str] = set()
        self._file_checkpoint_operations: set[str] = set()
        self._compaction_tasks: dict[str, CompactionTaskState] = {}
        # Background exit auto-compaction tasks, tracked separately so a linear
        # rewind can settle them without changing stop()/manual-compaction.
        self._exit_compaction_tasks: dict[str, asyncio.Task[Any]] = {}
        self._paused_root_dynamic_tools: dict[str, tuple[Any, ...]] = {}

    def set_connected_computers_resolver(
        self, resolver: Callable[[str], str | None] | None
    ) -> None:
        self._connected_computers_resolver = resolver

    def set_plugin_mcp_capabilities_resolver(
        self, resolver: Callable[[str], str | None] | None
    ) -> None:
        self._plugin_mcp_capabilities_resolver = resolver

    def set_mcp_app_context_resolver(
        self, resolver: Callable[[str], str | None] | None
    ) -> None:
        self._mcp_app_context_resolver = resolver

    def set_environment_context_resolver(
        self, resolver: Callable[[str], Sequence[str]] | None
    ) -> None:
        self._environment_context_resolver = resolver

    def set_environment_context_reset(
        self, reset: Callable[[str], None] | None
    ) -> None:
        self._environment_context_reset = reset

    def set_environment_context_commit(
        self, commit: Callable[[str], None] | None
    ) -> None:
        self._environment_context_commit = commit

    def _workspace_context(self, session_id: str) -> WorkspaceRuntimeContext:
        if self._workspace_context_resolver is not None:
            return self._workspace_context_resolver(session_id)
        host_path = self._session_manager.sandbox_workspace_for_session(session_id)
        return WorkspaceRuntimeContext(
            host_path=host_path,
            tool_cwd=str(host_path),
            lease_binding="sandbox",
            validate_host_path=True,
        )

    def _build_context_services(
        self,
        *,
        session_id: str,
        user_workspace: Any,
        user_id: str | None = None,
        message: Any | None = None,
        memory_enabled: bool = False,
        biz_role_owner: str | None = None,
        registry_token: str | None = None,
        registry_allowed: bool = True,
        memory_state: dict[str, Any] | None = None,
        memory_commit_ref: list[Callable[[], None]] | None = None,
        app_runtime_note: str | None = None,
        kb_note: KnowledgeBaseSelection | None = None,
        room_note: str | None = None,
        runtime_notes_active: bool = False,
        channel_context: ChannelContext | None = None,
    ) -> ContextServices:
        """Expose the host's domain reads to Context loaders, once per run.

        Loaders never reach into the orchestrator; they call exactly one
        fetcher from this bag. Blocking reads are offloaded so the parallel
        gather stays on the event loop.
        """

        async def load_profile(_ctx: ContextLoadContext) -> str:
            return await asyncio.to_thread(
                resolve_user_profile_prompt,
                self._user_profile_provider,
                self._user_profile_subject_resolver,
                session_id,
            )

        async def load_env_keys(_ctx: ContextLoadContext) -> list[str]:
            return await asyncio.to_thread(self._resolve_env_keys, session_id)

        async def load_tree(_ctx: ContextLoadContext) -> WorkspaceTreeScan:
            return await asyncio.to_thread(_scan_workspace_tree, user_workspace)

        async def load_group_workspace(_ctx: ContextLoadContext) -> str | None:
            return await asyncio.to_thread(self._session_manager.group_workspace_context, session_id)

        services = ContextServices(
            group_workspace=load_group_workspace,
            user_profile=load_profile,
            environment_keys=load_env_keys,
            workspace_tree=load_tree,
        )

        async def load_channel_context(_ctx: ContextLoadContext) -> ChannelContext | None:
            return channel_context

        services = replace(services, channel_context=load_channel_context)
        connected = self._connected_computers_resolver
        if connected is not None:

            async def load_connected(_ctx: ContextLoadContext) -> str | None:
                return await asyncio.to_thread(connected, session_id)

            services = replace(services, connected_computers=load_connected)
        plugin_mcp = self._plugin_mcp_capabilities_resolver
        if plugin_mcp is not None:

            async def load_plugin_mcp(_ctx: ContextLoadContext) -> str | None:
                return await asyncio.to_thread(plugin_mcp, session_id)

            services = replace(services, plugin_mcp_capabilities=load_plugin_mcp)
        mcp_app_context = self._mcp_app_context_resolver
        if mcp_app_context is not None:

            async def load_mcp_app_context(
                _ctx: ContextLoadContext,
            ) -> str | None:
                return await asyncio.to_thread(mcp_app_context, session_id)

            services = replace(
                services, mcp_app_context=load_mcp_app_context
            )
        agents_md = self._sandbox_agents_md_resolver
        if agents_md is not None:

            async def load_agents_md(_ctx: ContextLoadContext) -> str | None:
                return await agents_md(session_id)

            services = replace(services, sandbox_agents_md=load_agents_md)
        group_instruction = self._group_instruction_resolver
        if group_instruction is not None:

            async def load_group_instruction(
                _ctx: ContextLoadContext,
            ) -> tuple[str, str] | None:
                return await asyncio.to_thread(group_instruction, session_id)

            services = replace(
                services, group_instruction=load_group_instruction
            )
        if (
            memory_enabled
            and message is not None
            and self._memory_store is not None
        ):

            async def load_memory(ctx: ContextLoadContext) -> Any:
                coordinator = MemoryInjectionCoordinator(
                    self._memory_store, self._memory_service
                )
                query = ctx.user_query or ""
                result = await asyncio.to_thread(
                    coordinator.inject_for_chat,
                    user_id=user_id,
                    query=query,
                    biz_role_owner=biz_role_owner,
                    update_hit_count=False,
                )
                if memory_state is not None:
                    memory_state["injection_result"] = result
                if memory_commit_ref is not None and result["injected"]:
                    memory_commit_ref[:] = [
                        lambda: coordinator.commit_hit_count(result)
                    ]
                return result

            services = replace(services, memory_recall=load_memory)
        if (
            self._skill_registry is not None
            and message is not None
            and registry_allowed
        ):

            async def load_skill_recommendations(
                ctx: ContextLoadContext,
            ) -> list[Any]:
                if ctx.user_query is None:
                    return []
                results = await asyncio.to_thread(
                    self._skill_registry.auto_search,
                    message,
                    session_dir=user_workspace,
                    registry_token=registry_token,
                )
                return [item for item in results if not item.local]

            services = replace(
                services, skill_recommendations=load_skill_recommendations
            )
        if runtime_notes_active:

            async def load_app_runtime(_ctx: ContextLoadContext) -> str | None:
                return app_runtime_note

            services = replace(
                services, application_runtime=load_app_runtime
            )

        if kb_note is not None:

            async def load_kb_notes(
                _ctx: ContextLoadContext,
            ) -> KnowledgeBaseSelection:
                return kb_note

            services = replace(services, knowledge_base_notes=load_kb_notes)

        # 房间现场不随 runtime_notes_active 走：它只在协同空间叫醒智能体时才有值，
        # 不是一个「本轮注不注运行时说明」的开关问题。
        if room_note is not None:

            async def load_chat_room(_ctx: ContextLoadContext) -> str | None:
                return room_note

            services = replace(services, chat_room=load_chat_room)
        return services

    def _resolve_env_keys(self, session_id: str) -> list[str]:
        """仅暴露 Bash 作用域的变量名（global 桶 + 会话 runtime_env）。"""
        if self._environment_context_resolver is not None:
            try:
                return list(self._environment_context_resolver(session_id))
            except Exception:
                return ["__UNAVAILABLE__"]
        if self._env_resolver is not None:
            try:
                keys = list(self._env_resolver(session_id, None).keys())
                keys.insert(0, "__FULL_BASELINE__")
                return keys
            except Exception:
                logger.warning(
                    "env resolver failed while building prompt", exc_info=True
                )
        return []

    async def _complete_prompt_assembly(
        self,
        prompt: PromptBuildResult,
        load_context: ContextLoadContext | None = None,
    ) -> AssembledPrompt:
        context = prompt.assemble_context
        system = prompt.assembly
        if context is None or system is None:
            if system is not None:
                return system
            return AssembledPrompt(
                system_prompt=prompt.system_prompt,
                contexts=(),
                trace=AssemblyTrace(system_sections=(), contexts=()),
            )
        reuse_frozen = load_context is not None and _reuses_frozen_run_context(load_context)
        if reuse_frozen and load_context is not None:
            from blade_agent.host.prompting.builtin.runtime import load_group_workspace
            from blade_agent.host.prompting.types import Present

            current_group = await load_group_workspace(load_context)
            previous_group = load_context.prior.get("chat-group-workspace")
            if isinstance(current_group, Present) and (
                previous_group is None or previous_group.value is None
                or current_group.value.content != previous_group.value.content
            ):
                # An explicit move while waiting for an answer starts work in a
                # different directory. Reload its instructions instead of restoring A.
                reuse_frozen = False
        if reuse_frozen and load_context is not None:
            frozen = list(frozen_contexts_from_values(load_context.prior))
            # AskUser 的正文沿用原运行快照，但用户可在这次作答里重新声明或清空
            # 知识库选择；这项显式输入必须覆盖冻结值并进入标准投影。
            if load_context.services.knowledge_base_notes is not None:
                frozen = [
                    item for item in frozen if item.name != "knowledge-base-notes"
                ]
                frozen.append(
                    AssembledContext(
                        name="knowledge-base-notes",
                        order=KNOWLEDGE_BASE_NOTES_ORDER,
                        result=await load_knowledge_base_notes(load_context),
                        injection_policy="once",
                    )
                )
                frozen.sort(key=lambda item: (item.order, item.name))
            return AssembledPrompt(
                system_prompt=system.system_prompt,
                contexts=tuple(frozen),
                trace=AssemblyTrace(
                    system_sections=system.trace.system_sections,
                    contexts=(),
                ),
            )
        assemble_contexts = getattr(self._prompt_builder, "assemble_contexts", None)
        if callable(assemble_contexts):
            return await assemble_contexts(
                load_context or load_context_for_snapshot(context),
                system=system,
            )
        assemble = getattr(self._prompt_builder, "assemble", None)
        if callable(assemble):
            return await assemble(context)
        return system

    def apply_model_config(
        self,
        *,
        profile: Any,
        plan_progress_profile: Any,
        compactor_factory: Callable[..., Any] | None,
    ) -> None:
        """Switch all model-dependent defaults as one synchronous operation."""
        self._profile = profile
        self._default_enable_thinking = profile.enable_thinking
        self._context_window = profile.context_window
        self._plan_progress_profile = plan_progress_profile
        self._compactor_factory = compactor_factory

    @property
    def running_tasks(self) -> dict[str, asyncio.Task[ChatResult]]:
        return self._running_tasks

    def running_session_ids(self) -> set[str]:
        """Return a stable active-task snapshot for synchronous callers."""
        with self._running_tasks_lock:
            tasks = tuple(self._running_tasks.items())
        return {session_id for session_id, task in tasks if not task.done()}

    async def cancel_pending_compaction(self, session_id: str) -> None:
        """Cancel and await any in-flight compaction for the session — both the
        background exit auto-compaction and a manual /compact run.

        Called before a destructive linear rewind so a late-finishing compactor
        can't append to (or move the branch past) the tip that truncate_to() is
        about to delete.
        """
        exit_task = self._exit_compaction_tasks.get(session_id)
        if exit_task is not None and not exit_task.done():
            exit_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await exit_task
        # Manual /compact lives in a separate registry; settle it too.
        manual = self._compaction_tasks.get(session_id)
        if manual is not None and not manual.task.done():
            cancel_compaction_task(session_id, self._compaction_tasks)
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await manual.task

    def set_event_handler(self, event_handler: EventHandler | None) -> None:
        self._event_handler = event_handler

    def set_session_access_host_resolver(
        self, resolver: Callable[[str], Any | None] | None
    ) -> None:
        self._session_access_host_resolver = resolver

    def set_port_allocator(self, allocator: Callable[[str], Any] | None) -> None:
        self._port_allocator = allocator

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
        if request.session_id in self._file_checkpoint_operations:
            raise RuntimeError(
                f"Session '{request.session_id}' is restoring a checkpoint"
            )
        existing = self._running_tasks.get(request.session_id)
        if existing is not None and not existing.done():
            raise RuntimeError(f"Session '{request.session_id}' is already running")
        task = asyncio.create_task(
            self._run_chat(request, event_handler=event_handler),
            name=f"chat:{request.session_id}",
        )
        with self._running_tasks_lock:
            self._running_tasks[request.session_id] = task
        try:
            return await task
        finally:
            with self._running_tasks_lock:
                if self._running_tasks.get(request.session_id) is task:
                    self._running_tasks.pop(request.session_id, None)

    def stop(self, session_id: str) -> bool:
        stopped = False
        task = self._running_tasks.get(session_id)
        if task is not None and not task.done():
            task.cancel()
            stopped = True
        return cancel_compaction_task(session_id, self._compaction_tasks) or stopped

    async def stop_and_wait(self, session_id: str) -> None:
        """取消并等聊天任务真正结束——会话删除必须等到它落地,否则一个正要
        起工作流的 chat 会在资源清理之后才把工作流跑起来。"""
        task = self._running_tasks.get(session_id)
        compaction = self._compaction_tasks.get(session_id)
        self.stop(session_id)
        if task is not None:
            while not task.done():
                with contextlib.suppress(asyncio.CancelledError):
                    await asyncio.wait({task})
        if compaction is not None:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await compaction.task

    async def stop_all_and_wait(self) -> None:
        """Cancel every chat owned by this process and wait for terminal state writes."""
        chat_tasks = list(self._running_tasks.items())
        compaction_tasks = list(self._compaction_tasks.items())
        if not chat_tasks and not compaction_tasks:
            return
        for session_id, _task in chat_tasks:
            self.stop(session_id)
        for session_id, _state in compaction_tasks:
            cancel_compaction_task(session_id, self._compaction_tasks)
        await asyncio.gather(
            *(task for _session_id, task in chat_tasks),
            *(state.task for _session_id, state in compaction_tasks),
            return_exceptions=True,
        )

    def cleanup_session(self, session_id: str) -> None:
        """清理 session 关联的内存状态，由 Engine._cleanup_session_state 调用。"""
        self._paused_root_dynamic_tools.pop(session_id, None)
        self._compaction_tasks.pop(session_id, None)

    def reset_environment_context(self, session_id: str) -> None:
        """Reset the dynamic baseline after a history branch move."""
        if self._environment_context_reset is not None:
            self._environment_context_reset(session_id)

    async def run_manual_compaction(
        self,
        session_id: str,
        *,
        event_handler: EventHandler | None = None,
        wait: bool = True,
    ) -> Any:
        if session_id in self._file_checkpoint_operations:
            raise ManualCompactionConflictError("会话正在执行回溯，请等待操作完成")
        if session_id in self._chat_entry_operations:
            raise ManualCompactionConflictError("会话正在对话中，请等待结束后再整理")
        history_store = await asyncio.to_thread(self._session_manager.history_store, session_id)
        session_llm = (
            self._session_llm_factory(session_id, None)
            if self._session_llm_factory is not None
            else None
        )

        def _factory_with_session_llm(sid: str) -> Any:
            return self._compactor_factory(sid, llm=session_llm)

        return await run_manual_compaction(
            compactor_factory=_factory_with_session_llm
            if session_llm
            else self._compactor_factory,
            session_id=session_id,
            history_store=history_store,
            running_tasks=self._running_tasks,
            compaction_tasks=self._compaction_tasks,
            event_handler=event_handler or self._event_handler,
            wait=wait,
        )

    def _build_tracker_llm(
        self, profile: Any, *, session_id: str | None = None
    ) -> LLMClient:
        llm: LLMClient = OpenAICompatLLMClient(profile)
        if (
            session_id
            and self._session_llm_factory is not None
            and profile.model_auth_mode == "current_user"
        ):
            from ..llm.session_client import SessionScopedLLMClient

            session_llm = self._session_llm_factory(session_id, profile.model)
            if isinstance(session_llm, SessionScopedLLMClient):
                llm = SessionScopedLLMClient(
                    llm,
                    session_llm.session_api_key,
                    user_id=session_llm.session_user_id,
                )
        if self._tracing_provider is None:
            return llm
        return TracingLLMClient(llm, self._tracing_provider)

    async def _run_chat(
        self,
        request: ChatRequest,
        *,
        event_handler: EventHandler | None = None,
    ) -> ChatResult:
        if self._pre_chat_hook is not None:
            maybe = self._pre_chat_hook(request.session_id)
            if inspect.isawaitable(maybe):
                # 允许异步预回调:首轮资源物化要在本轮 HookRunner 构造之前有界地等一下
                await maybe

        session_info = self._session_manager.index.get(request.session_id)
        if session_info is None:
            raise ValueError(f"Session '{request.session_id}' not found")
        if session_info.initiator is None:
            await asyncio.to_thread(
                self._session_manager.index.record_initiator,
                request.session_id, "sdk" if request.headless else "ui",
            )
        effective_compaction_ratio = resolve_compaction_ratio(
            request.compaction_ratio,
            session_info,
            self._global_compaction_ratio,
        )
        compaction_enabled = effective_compaction_ratio > 0

        if self._port_allocator:
            await asyncio.to_thread(self._port_allocator, request.session_id)

        handler = event_handler or self._event_handler
        # history_store() eagerly reads + json.loads()整个 session.jsonl，
        # 单 session 也可能几十毫秒；同步调用会卡住事件循环，影响其它并发 session。
        prestart_timing: dict[str, float] = {"compaction_ms": 0.0}

        stage_started = time.monotonic()
        history_store = await asyncio.to_thread(
            self._session_manager.history_store, request.session_id
        )
        prestart_timing["history_store_ms"] = (
            time.monotonic() - stage_started
        ) * 1000.0
        context_builder = ContextBuilder(history_store)
        # 持久 session 时容器挂的是 user 级共享 workspace，tool 的 cwd 必须用同一 resolver；
        # 否则 BashToolProvider 解析出来的默认 cwd 在 sandbox runtime root 外面，
        # 第一条 Bash/BgBash 命令会被 sandbox 拒绝。
        workspace_context = self._workspace_context(request.session_id)
        artifact_cwd = workspace_context.tool_cwd
        user_workspace = workspace_context.host_path
        from ..sessions.image_assets import ImageAssetStore, current_image_store
        image_store = ImageAssetStore(self._session_manager.session_dir(request.session_id))
        # _run_chat owns its asyncio Task; children inherit this session-bound scope.
        current_image_store.set(image_store)
        if workspace_context.validate_host_path and not user_workspace.is_dir():
            raise RuntimeError(
                "项目文件夹已被移动或删除，无法继续工作。"
                "你可以重新导入它作为新项目；本项目的历史记录仍可查看。"
            )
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
                raise ValueError("solution registry is not configured")
            else:
                # 已有会话只读取其不可变快照；内置 Solution 才回退到镜像 registry。
                local_solution = (
                    self._session_solution_resolver(request.session_id)
                    if self._session_solution_resolver is not None
                    else None
                )
                if (
                    local_solution is None
                    and getattr(session_info, "solution_ref", None) is None
                    and getattr(session_info, "solution_id", None) is None
                    and getattr(session_info, "template_id", None) is None
                ):
                    raise ValueError(
                        "该会话绑定的临时 Solution 快照不可用。"
                        "请重新上传 Solution 并创建新会话；历史消息仍可查看。"
                    )
                solution = _resolve_session_solution(
                    registry=self._solution_registry,
                    solution_id=resolved_id,
                    local_solution=local_solution,
                )
                solution = apply_session_setup_snapshot(
                    self._session_manager,
                    request.session_id,
                    solution,
                )
        else:
            template = TEMPLATES[TemplateId(resolved_id)]
        virtual_solution, virtual_biz_role_id = (
            build_virtual_solution_from_session_setup_snapshot(
                self._session_manager,
                request.session_id,
            )
        )
        if virtual_solution is not None:
            template = None
            solution = virtual_solution
            resolved_kind = "solution"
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

        paused_dynamic_tools = self._paused_root_dynamic_tools.get(
            request.session_id, ()
        )

        current_branch_tip = (
            request.branch_tip
            if request.branch_tip is not None
            else history_store.active_branch
        )
        stage_started = time.monotonic()
        llm_history = await asyncio.to_thread(
            context_builder.build_llm_context, branch_tip=current_branch_tip
        )
        prestart_timing["build_context_ms"] = (
            time.monotonic() - stage_started
        ) * 1000.0

        effective_tool_filter = mode.tool_filter
        if request.headless:
            effective_tool_filter = build_headless_tool_filter(mode.tool_filter)

        disable_tools = list(getattr(session_info, "disable_tools", ()))
        todo_resolver = getattr(self, "_todo_preference_resolver", None)
        if (
            session_info.user_id
            and callable(todo_resolver)
            and todo_resolver(session_info.user_id)
            and USER_HIDDEN_TODO_TOOL not in disable_tools
        ):
            disable_tools.append(USER_HIDDEN_TODO_TOOL)
        mode_registry = _build_mode_tool_registry(
            self._tool_registry,
            effective_tool_filter,
            disable_tools=disable_tools,
        )
        if request.headless:
            inject_submit_result_tool(
                mode_registry,
                request.output_schema,
                request.submit_result_validator,
            )
        if paused_dynamic_tools:
            # Session MCP is rebuilt from its creation-time catalog. Restoring
            # old entries would bypass current session exclusions and credentials.
            entries_to_load = [
                entry for entry in paused_dynamic_tools
                if not entry.runtime_name.startswith("mcp_")
                and entry.runtime_name not in disable_tools
                and entry.runtime_name not in effective_tool_filter.exclude_names
                and (effective_tool_filter.include_names is None
                     or entry.runtime_name in effective_tool_filter.include_names)
            ]
            if entries_to_load:
                mode_registry.load_dynamic_tools(entries_to_load)
        mcp_sources, skip_confirmations, channel_context = await asyncio.to_thread(
            self._session_manager.read_chat_runtime,
            request.session_id,
            request.client_request_id or "",
        )
        async def load_mcp_credential(source_id: str) -> tuple[str | None, bool]:
            current = await asyncio.to_thread(
                self._session_manager.read_mcp_sources,
                request.session_id,
                include_credentials=True,
            )
            return next((
                (source.get("bearer_token"), bool(source.get("credential_revoked")))
                for source in current if source["id"] == source_id
            ), (None, True))

        if mode.id == ModeId.EXECUTING and mcp_sources:
            mcp_catalog = await asyncio.to_thread(
                self._session_manager.read_mcp_catalog, request.session_id,
            )
            await load_session_mcp_tools(
                mode_registry, mcp_sources, mcp_catalog,
                credential_loader=load_mcp_credential,
                allowed_tools=effective_tool_filter.include_names,
                excluded_tools=set(disable_tools) | set(effective_tool_filter.exclude_names),
            )
        effective_max_turns = self._resolve_max_turns(mode)
        # 该变量未使用
        # tool_specs = mode_registry.to_llm_schema()
        available_tools = mode_registry.list_tools()
        session_config = await asyncio.to_thread(self._session_manager.get_session_config, request.session_id)
        llm_config = build_llm_config(
            request=request,
            mode=mode,
            session_config=session_config,
            default_model=self._llm.default_model,
            default_enable_thinking=self._default_enable_thinking,
            context_window=self._context_window,
            model_profile_resolver=self._model_profile_resolver,
        )
        session_llm = (
            self._session_llm_factory(request.session_id, llm_config.model)
            if self._session_llm_factory is not None
            else self._llm
        )
        compaction_llm = session_llm
        if (
            self._compactor_factory is not None
            and self._session_llm_factory is not None
            and session_config.model != llm_config.model
        ):
            compaction_llm = self._session_llm_factory(
                request.session_id,
                session_config.model,
            )
        compactor = (
            self._compactor_factory(
                request.session_id,
                history_store=history_store,
                context_builder=context_builder,
                llm=compaction_llm,
                compaction_ratio_override=request.compaction_ratio,
            )
            if self._compactor_factory is not None
            else None
        )
        memory_enabled = bool(getattr(session_info, "memory_enabled", True))
        registry_allowed = (
            solution.skill_tools_enabled if solution is not None else True
        )
        prompt_builtin_skills = (
            self._builtin_skills_resolver(session_info.id)
            if self._builtin_skills_resolver is not None
            else self._builtin_skills
        )
        # 记忆/技能推荐现在随 Context 在运行启动时并行加载；这里只保留
        # 命中计数的一次性提交位，等 ChatStart 放行、首次 dispatch 前才提交。
        memory_state: dict[str, Any] = {}
        memory_commit_ref: list[Callable[[], None]] = []
        # _build_prompt 内部含技能语义搜索、Jinja2 渲染，均为同步 CPU/IO 操作，
        # 包一层线程池避免卡住事件循环。
        stage_started = time.monotonic()
        prompt = await asyncio.to_thread(
            self._build_prompt,
            message=request.message,
            template=template,
            solution=solution,
            biz_role_id=prompt_biz_role_id,
            session_id=session_info.id,
            mode=mode,
            session_user_id=session_info.user_id,
            session_dir=user_workspace,
            tools=available_tools,
            registry_allowed=registry_allowed,
            builtin_skills=prompt_builtin_skills,
            headless=request.headless,
            output_schema=request.output_schema,
            compaction_enabled=compaction_enabled,
        )
        prestart_timing["build_prompt_ms"] = (time.monotonic() - stage_started) * 1000.0
        prestart_timing["total_pre_chat_start_ms"] = sum(prestart_timing.values())
        logger.info(
            "chat prestart timing session=%s history_store_ms=%.3f build_context_ms=%.3f compaction_ms=%.3f build_prompt_ms=%.3f total_pre_chat_start_ms=%.3f",
            request.session_id,
            prestart_timing["history_store_ms"],
            prestart_timing["build_context_ms"],
            prestart_timing["compaction_ms"],
            prestart_timing["build_prompt_ms"],
            prestart_timing["total_pre_chat_start_ms"],
        )
        chat_run_id = str(uuid.uuid4())
        first_turn_id = str(uuid.uuid4())

        # Emit memory injection event per task-18 spec
        # trace headers 始终注入：PayloadLoggingLLMClient（无论是否启用 tracing
        # provider）都靠 X-Trace-Session-Id 提取 session_id 来落盘 debug log。
        # 装饰器链内部会把 trace header 在 outbound 时 strip 掉，不会泄漏到 LLM provider。
        tracing_headers = build_trace_headers(
            request.session_id,
            chat_run_id,
            "root",
            source="sdk" if request.headless else "ui",
        )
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
        multimodal_llm_config = llm_config
        session_api_key = getattr(session_llm, "session_api_key", None)
        if session_api_key and not multimodal_llm_config.api_key:
            multimodal_llm_config = replace(
                multimodal_llm_config,
                api_key=session_api_key,
            )
        multimodal_policy = await build_multimodal_policy_async(
            profile=(
                self._model_profile_resolver(llm_config.model)
                if self._model_profile_resolver is not None
                else self._profile
            ),
            llm_config=multimodal_llm_config,
        )
        # Preserve uploaded images independently of the selected model; the
        # provider boundary applies the effective vision capability.
        image_attachment_policy = ImageAttachmentPolicy()
        runtime_user_message: dict[str, Any] | None = None
        interaction_messages: list[dict[str, Any]] = []
        if request.message is not None:
            runtime_message = await asyncio.to_thread(
                _inject_image_attachments, request.message,
                user_workspace,
                image_attachment_policy,
            )
            runtime_message = await asyncio.to_thread(image_store.externalize, runtime_message)
            runtime_user_message = {
                "role": "user",
                "content": runtime_message,
            }
            annotate_image_part_indices(runtime_user_message)
            # 用户 entry 就是用户原话：记忆、技能推荐、应用状态和知识库说明
            # 现在都是 Context，不再改写这条消息。
            stored_runtime_message: dict[str, Any] = dict(runtime_user_message)
            display_content = (
                request.display_message
                if request.display_message is not None
                else runtime_message
            )
            from ..sessions.image_assets import display_with_images
            display_content = await asyncio.to_thread(image_store.externalize, display_content)
            display_content = display_with_images(display_content, runtime_message)
            interaction_messages = [{"role": "user", "content": display_content}]
        direct_user_entry: dict[str, Any] | None = None
        if request.message is not None:
            # Snapshot skill_data/ keyed by the tip BEFORE this message: disk now
            # reflects the end of the previous turn = the "before this message"
            # state that rewinding to this checkpoint should restore.
            snapshot_prev_tip = current_branch_tip
            # Snapshot BEFORE appending the user message: the leaf/has-children
            # decision must read the pre-append graph (after the append, prev_tip
            # would have this new message as a child and look non-overwritable).
            # The append doesn't touch skill_data/, so the captured files match.
            await self._maybe_snapshot_skill_files(
                request.session_id,
                session_info,
                user_workspace,
                snapshot_prev_tip,
                history_store=history_store,
            )
            # Runtime-only prefixes (for example the browser assistant protocol)
            # must not live in the public content field. Projection consumers may
            # legitimately fall back to ``content``; keeping it user-visible by
            # construction prevents an internal prompt from flashing in the UI.
            runtime_content = stored_runtime_message.get("content")
            stored_user_message = {
                **stored_runtime_message,
                "content": display_content,
                "_display_content": display_content,
            }
            if request.start_reason == "background-completion":
                stored_user_message["_start_reason"] = request.start_reason
            if runtime_content != display_content:
                stored_user_message["_runtime_content"] = runtime_content
            direct_user_entry = {
                "kind": "message",
                "loop_name": "root",
                "message": stored_user_message,
                **(
                    {"client_request_id": request.client_request_id}
                    if request.client_request_id
                    else {}
                ),
            }

        current_branch_tip_ref = [current_branch_tip]
        # Compact the already-closed history before opening this turn.  The
        # atomic open_step below then projects Context and appends the direct
        # user entry, preserving Context -> direct user in durable history.
        stage_started = time.monotonic()
        if compactor is not None:
            compacted_tip = await compact_history_before_turn(
                compactor=compactor,
                session_id=request.session_id,
                branch_tip=current_branch_tip_ref[0],
                history_store=history_store,
                context_builder=context_builder,
                event_handler=handler,
            )
            if compacted_tip is not None:
                current_branch_tip_ref[0] = compacted_tip
                current_branch_tip = compacted_tip
        prestart_timing["compaction_ms"] = (time.monotonic() - stage_started) * 1000.0

        biz_role_owner = build_biz_role_owner(
            solution_ref_manifest_id(solution.ref)
            if solution is not None and solution.ref is not None
            else (solution.id if solution is not None else None),
            prompt_biz_role_id,
        )
        runtime_notes_active = (
            request.start_reason not in _CONTINUATION_START_REASONS
        )
        load_context = ContextLoadContext(
            snapshot=prompt.assemble_context,
            session_id=request.session_id,
            user_id=session_info.user_id,
            loop_name="root",
            start_reason=request.start_reason,
            run_id=chat_run_id,
            branch_tip=current_branch_tip,
            user_message=request.message,
            user_query=user_query(request.message),
            services=self._build_context_services(
                session_id=session_info.id,
                user_workspace=user_workspace,
                user_id=session_info.user_id,
                message=request.message,
                memory_enabled=memory_enabled,
                biz_role_owner=biz_role_owner,
                registry_token=request.registry_token,
                registry_allowed=registry_allowed,
                memory_state=memory_state,
                memory_commit_ref=memory_commit_ref,
                app_runtime_note=request.app_runtime_note,
                kb_note=request.kb_note,
                room_note=request.room_note,
                runtime_notes_active=runtime_notes_active,
                channel_context=channel_context,
            ),
            shared=prompt.assemble_context.shared,
        )
        opened_step = await open_step(
            session_id=request.session_id,
            load_context=load_context,
            assemble=lambda context: self._complete_prompt_assembly(prompt, context),
            projector=self._context_projector,
            context_builder=context_builder,
            history_store=history_store,
            branch_tip=current_branch_tip,
            direct_user_entry=direct_user_entry,
            event_handler=handler,
        )
        if self._environment_context_commit is not None:
            self._environment_context_commit(request.session_id)
        injection_result = memory_state.get("injection_result")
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
                handler,
                "memory:inject:done",
                session_id=request.session_id,
                chat_run_id=chat_run_id,
                turn_id=first_turn_id,
                memory_refs=memory_refs,
            )
        else:
            memory_refs = []
            emit(
                handler,
                "memory:inject:none",
                session_id=request.session_id,
                chat_run_id=chat_run_id,
                turn_id=first_turn_id,
            )
        prompt_assembly = opened_step.assembly
        current_branch_tip = opened_step.branch_tip
        current_branch_tip_ref[0] = current_branch_tip
        current_turn_start_entry_id = opened_step.user_entry_id
        # 本轮运行写入的条目都在这个边界之后：有用户消息时是用户消息条目；续跑（父回路继续、
        # 作答恢复等 message=None）没有用户消息，用本轮开始时的分支末端。失败时只在边界之后找失败条目，
        # 不能把错误说明挂到更早的失败回合上。
        failure_search_after_id = current_turn_start_entry_id or current_branch_tip
        llm_history = opened_step.history
        if request.message is not None:
            if not request.headless:
                emit(
                    handler,
                    "user:message",
                    request.session_id,
                    entry_id=current_turn_start_entry_id,
                    display_content=display_content,
                    start_reason=request.start_reason,
                    client_request_id=request.client_request_id,
                    chat_run_id=chat_run_id,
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
            current_branch_tip_ref[0] = current_branch_tip
        plan_progress_tracker: PlanProgressTracker | None = None
        plan_path = user_workspace / "PLAN.yaml"
        if mode.id == ModeId.EXECUTING and plan_path.exists():
            plan_progress_tracker = PlanProgressTracker(
                plan_yaml_path=plan_path,
                profile=self._plan_progress_profile,
                event_handler=handler,
                session_id=request.session_id,
                llm_factory=lambda profile: self._build_tracker_llm(
                    profile, session_id=request.session_id
                ),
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
            from ..sessions.image_assets import expose_user_images
            expose_user_images(entry)
            normalized = normalize_runtime_entry_in_place(entry)
            entry_payload = with_persisted_tool_display_names(
                normalized.entry,
                self._display_name_resolver,
            )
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
        latest_request_assembly_trace = assembly_trace_as_dict(prompt_assembly.trace)
        latest_request_projection_trace = context_projection_trace_as_dict(
            opened_step.projection
        )
        initial_projection_trace_pending = True
        initial_system_prompt_pending = True

        def _record_request_system_assembly(assembly: AssembledPrompt) -> None:
            latest_request_assembly_trace["system_sections"] = assembly_trace_as_dict(
                assembly.trace
            )["system_sections"]

        def _record_request_projection(projection: Any) -> None:
            nonlocal latest_request_projection_trace
            nonlocal initial_projection_trace_pending
            trace = context_projection_trace_as_dict(projection)
            if initial_projection_trace_pending:
                initial_projection_trace_pending = False
                if all(item.action == "retained" for item in projection.projected):
                    return
            latest_request_projection_trace = trace

        def _request_decision_trace() -> dict[str, Any]:
            return {
                "assembly": latest_request_assembly_trace,
                "projection": latest_request_projection_trace,
            }

        async def _build_current_system_assembly() -> AssembledPrompt:
            refreshed_workspace = self._workspace_context(request.session_id).host_path
            refreshed_prompt = await asyncio.to_thread(
                self._build_prompt,
                # 动态来源已迁入 Context，system sections 只含固定规则；刷新
                # system prompt 不会重新读取偏好、记忆或环境。
                message=None,
                template=template,
                solution=solution,
                biz_role_id=prompt_biz_role_id,
                session_id=session_info.id,
                mode=mode,
                session_user_id=session_info.user_id,
                session_dir=refreshed_workspace,
                tools=available_tools,
                registry_allowed=registry_allowed,
                builtin_skills=prompt_builtin_skills,
                headless=request.headless,
                output_schema=request.output_schema,
                compaction_enabled=compaction_enabled,
            )
            if refreshed_prompt.assembly is not None:
                return refreshed_prompt.assembly
            return AssembledPrompt(
                system_prompt=refreshed_prompt.system_prompt,
                contexts=(),
                trace=AssemblyTrace(system_sections=(), contexts=()),
            )

        async def _refresh_system_prompt() -> str:
            nonlocal initial_system_prompt_pending
            if initial_system_prompt_pending:
                initial_system_prompt_pending = False
                return prompt_assembly.system_prompt
            assembly = await _build_current_system_assembly()
            _record_request_system_assembly(assembly)
            return assembly.system_prompt

        async def _rebind_workspace_runtime() -> None:
            nonlocal artifact_cwd
            artifact_cwd = self._workspace_context(request.session_id).tool_cwd
            if self._workspace_runtime_rebinder is not None:
                self._workspace_runtime_rebinder(request.session_id)

        async def _call_agent_loop(history: list[dict[str, Any]]) -> Any:
            llm_request_hooks: list[LlmRequestHook] = []
            if compactor is not None:
                llm_request_hooks.append(
                    CompressLlmRequestHook(
                        compactor=compactor,
                        session_id=request.session_id,
                        history_store=history_store,
                        context_builder=context_builder,
                        current_branch_tip_ref=current_branch_tip_ref,
                        current_turn_start_entry_id=current_turn_start_entry_id,
                        projector=self._context_projector,
                        assembly=prompt_assembly,
                        on_projection=_record_request_projection,
                    )
                )
            context_rehydrator = ForcedCompactionContextRehydrator(
                session_id=request.session_id,
                history_store=history_store,
                context_builder=context_builder,
                projector=self._context_projector,
                current_branch_tip_ref=current_branch_tip_ref,
                assembly=prompt_assembly,
                on_projection=_record_request_projection,
            )
            hook_runner = (
                await asyncio.to_thread(
                    self._hook_runner_factory,
                    request.session_id,
                    # callable:同一轮里工作区可能被 cd/切项目改掉,hook 执行时现取
                    lambda: self._workspace_context(request.session_id).tool_cwd,
                    llm_request_hooks,
                )
                if self._hook_runner_factory is not None
                else (
                    HookRunner([], llm_request_hooks=llm_request_hooks)
                    if llm_request_hooks
                    else None
                )
            )
            if hook_runner is not None and hook_runner.has_hooks and request.message:
                # ChatStart:deny 按契约(core/hooks.py 事件语义表)拦截本轮,
                # reason 直接作为回复返回给用户,不进 agent loop。
                start_ctx = HookContext(
                    history=list(history),
                    session_id=request.session_id,
                    cwd=self._workspace_context(request.session_id).tool_cwd,
                    _event_handler=event_handler,
                )
                start_result = await hook_runner.check_chat_start(
                    start_ctx, message_text_for_memory(request.message)
                )
                if start_result.decision == "deny":
                    logger.info("ChatStart hook deny: %s", start_result.reason)
                    from blade_agent.core.runtime.types import AgentLoopResult

                    reason = start_result.reason or "本条消息被 ChatStart hook 拒绝"
                    # 拒绝语必须像正常回复一样持久化并广播——绕过 agent_loop 就没有
                    # on_entry,Web 端 chat:end 刷新只会看到一个空回合。
                    _record_interaction_message(
                        {"role": "assistant", "content": reason}
                    )
                    return AgentLoopResult(output=reason, turns_used=0)

            def _current_tool_cwd() -> str:
                nonlocal artifact_cwd
                artifact_cwd = self._workspace_context(request.session_id).tool_cwd
                return artifact_cwd

            def _current_workspace_root() -> str:
                current = self._workspace_context(request.session_id)
                if current.path_namespace == "native":
                    return current.tool_cwd
                return str(current.host_path)

            _background_delivery = (
                self._background_task_drainer(request.session_id)
                if self._background_task_drainer is not None
                else None
            )
            _background_take, _background_confirm, _background_wait = (
                _background_delivery
                if _background_delivery is not None
                else (None, None, None)
            )

            workspace_context = self._workspace_context(request.session_id)
            active_llm = session_llm
            if compactor is not None:
                active_llm = CompactionRetryLLMClient(
                    session_llm,
                    compactor=compactor,
                    session_id=request.session_id,
                    history_store=history_store,
                    branch_tip_ref=current_branch_tip_ref,
                    event_handler=handler,
                    rehydrate=lambda messages: _rehydrate_after_forced_compaction(
                        context_rehydrator,
                        messages,
                        handler,
                    ),
                )
            # ChatStart 已放行，本次准备的 Context 即将进入首次 LLM dispatch：
            # 此时才提交记忆命中计数（Steer/AskUser/工具轮次/重试都不再增加）。
            if memory_commit_ref:
                commit = memory_commit_ref[0]
                memory_commit_ref.clear()
                await asyncio.to_thread(commit)
            return await agent_loop(
                llm=active_llm,
                llm_config=llm_config,
                system_prompt=prompt.system_prompt,
                history=history,
                get_tool_specs=mode_registry.to_llm_schema,
                call_tool=mode_registry.call_tool,
                resolve_tool_name=mode_registry.resolve_from_llm,
                context=ToolCallContext(
                    session_id=request.session_id,
                    loop_name="root",
                    cwd=_current_tool_cwd(),
                    workspace_root=_current_workspace_root(),
                    runtime_home=workspace_context.runtime_home,
                    path_namespace=workspace_context.path_namespace,
                    cwd_resolver=_current_tool_cwd,
                    workspace_root_resolver=_current_workspace_root,
                    max_turns=effective_max_turns,
                    trace_context=tracing_headers,
                    event_handler=handler,
                    mode=mode.id.value,
                    tool_registry=mode_registry,
                    multimodal_policy=multimodal_policy,
                    persist_entry=_persist_shared_entry,
                    turn_id_factory=lambda turn_number: (
                        first_turn_id
                        if turn_number == 1
                        else f"turn:root:{turn_number}:{uuid.uuid4().hex}"
                    ),
                    take_background_notifications=_background_take,
                    confirm_background_notified=_background_confirm,
                    wait_for_background_completion=_background_wait,
                    on_background_task_completed=self._on_bg_complete,
                    drain_pending_user_messages=(
                        self._pending_user_message_drainer(request.session_id)
                        if self._pending_user_message_drainer is not None
                        else None
                    ),
                    prepare_pending_user_message=lambda message: (
                        asyncio.to_thread(
                            _inject_image_attachments, message,
                            self._workspace_context(request.session_id).host_path,
                            image_attachment_policy,
                        )
                    ),
                    model=llm_config.model if llm_config is not None else None,
                ),
                pause_on_tools=set()
                if request.headless
                else set(mode.pause_on_tools) or None,
                terminal_tools=HEADLESS_TERMINAL_TOOLS if request.headless else None,
                max_turns=effective_max_turns,
                tool_approval=(
                    AutoApproveToolApproval()
                    if request.headless or skip_confirmations
                    else request.tool_approval_override or self._tool_approval
                ),
                hook_runner=hook_runner,
                event_handler=handler,
                on_entry=_record_interaction_message,
                on_no_tool_call=on_no_tool_call,
                plan_progress_tracker=plan_progress_tracker,
                tracing_provider=self._tracing_provider,
                suppress_llm_error=lambda exc: isinstance(exc, ContextLengthExceeded),
                system_prompt_resolver=_refresh_system_prompt,
                on_workspace_path_changed=_rebind_workspace_runtime,
                decision_trace_resolver=_request_decision_trace,
            )

        started = time.monotonic()
        chat_run_started_at = datetime.now(timezone.utc).isoformat()
        tracker_registered = False

        def _record_chat_run_timing(status: str) -> None:
            """结算本次用户轮的真实墙钟区间，写进既有注解通道（#2581 A3）。"""
            try:
                record_run_timing(
                    history_store,
                    run_id=chat_run_id,
                    scope="chat",
                    loop_name="root",
                    started_at=chat_run_started_at,
                    duration_ms=int((time.monotonic() - started) * 1000),
                    status=status,  # type: ignore[arg-type]
                    anchor_entry_id=first_turn_id,
                    start_reason=request.start_reason,
                )
            except Exception:
                logger.warning(
                    "记录用户轮运行区间失败 session=%s run=%s",
                    request.session_id,
                    chat_run_id,
                    exc_info=True,
                )

        async def _persist_error_text(message: str) -> None:
            # agent_loop 可能已经落盘了一条失败的助手消息：用独立注记补上错误说明，不改写 JSONL。
            # 读取整段历史是同步文件 IO，放到线程里，避免在失败路径上卡住事件循环；
            # 只找 _error 标记，不需要外置的正文与工具结果，materialize_external=False 不读那些文件。
            entries = await asyncio.to_thread(
                history_store.entries,
                branch_tip=current_branch_tip_ref[0],
                materialize_external=False,
            )
            # 边界在当前分支里找不到时，视为本轮还没有失败条目（宁可新建失败回合，也不挂到旧回合上）
            start = next(
                (i + 1 for i, entry in enumerate(entries)
                 if entry.get("id") == failure_search_after_id),
                0 if failure_search_after_id is None else len(entries),
            )
            failed = next(
                (entry for entry in reversed(entries[start:])
                 if entry.get("kind") == "message"
                 and entry.get("loop_name", "root") == "root"
                 and isinstance(entry.get("message"), dict)
                 and entry["message"].get("_error") is True),
                None,
            )
            if failed is None:
                turn_id = _record_interaction_message({
                    "role": "assistant", "content": "", "_error": True,
                    "_error_message": message,
                })
                emit(handler, "loop:turn", request.session_id,
                     loop_name="root", turn_id=turn_id)
                emit(handler, "llm:response:done", request.session_id,
                     loop_name="root", content="", tool_calls=[],
                     status="failed", error=True)
            else:
                history_store.append_annotation({
                    "kind": "turn_error", "loop_name": "root",
                    "data": {"turn_id": failed["id"], "error_message": message},
                })

        def _finish_interrupted() -> None:
            duration_ms = int((time.monotonic() - started) * 1000)
            _record_chat_run_timing("cancelled")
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
                chat_run_id=chat_run_id,
            )
            finish_chat_tracing(
                provider=self._tracing_provider,
                flush_lock=self._tracing_flush_lock,
                session_id=request.session_id,
                chat_run_id=chat_run_id,
                status="interrupted",
                duration_ms=duration_ms,
            )

        try:
            if self._set_plan_tracker is not None:
                self._set_plan_tracker(request.session_id, plan_progress_tracker)
                tracker_registered = True

            await asyncio.to_thread(
                self._session_manager.index.update_status,
                request.session_id, SessionStatus.RUNNING,
                workspace_snapshot=(
                    getattr(session_info, "workspace_path", None),
                    getattr(session_info, "chat_group_id", None),
                ),
            )
            emit(
                handler,
                "chat:start",
                request.session_id,
                message=message_preview(request.message),
                chat_run_id=chat_run_id,
                prestart_timing=prestart_timing,
            )
            if self._tracing_provider is not None:
                try:
                    self._tracing_provider.on_chat_start(
                        session_id=request.session_id,
                        chat_run_id=chat_run_id,
                        loop_name="root",
                        metadata={
                            "mode": mode.id.value,
                            "model": llm_config.model,
                            **prestart_timing,
                        },
                    )
                except Exception:
                    pass


            loop_result = await _call_agent_loop(llm_history)
        except asyncio.CancelledError:
            _finish_interrupted()
            raise
        except Exception as exc:
            duration_ms = int((time.monotonic() - started) * 1000)
            _record_chat_run_timing("failed")
            self._session_manager.index.update_status(
                request.session_id, SessionStatus.FAILED
            )
            error_message = _user_visible_error(exc)
            try:
                await _persist_error_text(error_message)
            except Exception:
                logger.exception("failed to persist chat error text for session %s", request.session_id)
            emit(handler, "system:error", request.session_id, message=error_message)
            failed_end_payload: dict[str, Any] = {
                "status": "failed",
                "duration_ms": duration_ms,
                "chat_run_id": chat_run_id,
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
            finish_chat_tracing(
                provider=self._tracing_provider,
                flush_lock=self._tracing_flush_lock,
                session_id=request.session_id,
                chat_run_id=chat_run_id,
                status="failed",
                duration_ms=duration_ms,
            )
            raise
        finally:
            if tracker_registered and self._set_plan_tracker is not None:
                self._set_plan_tracker(request.session_id, None)

        duration_ms = int((time.monotonic() - started) * 1000)
        paused = loop_result.pause_tool is not None
        if paused:
            dynamic_snapshot = getattr(mode_registry, "dynamic_tool_entries", None)
            dynamic_entries = (
                tuple(dynamic_snapshot()) if callable(dynamic_snapshot) else ()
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
            diagnostic = _user_visible_error(RuntimeError(diagnostic))
            logger.error(
                "agent_loop returned empty output for session %s: %s",
                request.session_id,
                diagnostic,
            )
            # 与异常路径同样先落盘失败回合、再发 system:error：错误气泡要锚在本轮失败回合上
            try:
                await _persist_error_text(diagnostic)
            except Exception:
                logger.exception("failed to persist chat error text for session %s", request.session_id)
            emit(handler, "system:error", request.session_id, message=diagnostic)
            self._session_manager.index.update_status(
                request.session_id, SessionStatus.FAILED
            )
        elif headless_outcome.missing_result or headless_outcome.delivered_error:
            self._session_manager.index.update_status(
                request.session_id, SessionStatus.FAILED
            )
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
            "chat_run_id": chat_run_id,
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
        # Snapshot the final branch leaf before telling clients the turn is done.
        try:
            await self._maybe_snapshot_skill_files(
                request.session_id,
                session_info,
                user_workspace,
                current_branch_tip_ref[0],
                history_store=history_store,
            )
        except asyncio.CancelledError:
            _finish_interrupted()
            raise
        emit(
            handler,
            "chat:end",
            request.session_id,
            **end_payload,
        )
        _record_chat_run_timing("paused" if paused else "completed")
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

            exit_compaction_task = asyncio.create_task(
                _run_exit_auto_compaction(),
                name=f"auto-compact-exit:{request.session_id}",
            )
            # Track so a destructive linear rewind can cancel/await it first: this
            # background task holds the old branch_tip and could append a compaction
            # entry parented to a tip that truncate_to() just deleted. Kept in a
            # dedicated registry so stop()/manual-compaction behavior is unchanged.
            self._exit_compaction_tasks[request.session_id] = exit_compaction_task

            def _clear_exit_compaction(_done: asyncio.Task[Any]) -> None:
                if self._exit_compaction_tasks.get(request.session_id) is _done:
                    self._exit_compaction_tasks.pop(request.session_id, None)

            exit_compaction_task.add_done_callback(_clear_exit_compaction)
        finish_chat_tracing(
            provider=self._tracing_provider,
            flush_lock=self._tracing_flush_lock,
            session_id=request.session_id,
            chat_run_id=chat_run_id,
            status=status,
            duration_ms=duration_ms,
        )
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
            interaction_messages=tuple(interaction_messages),
            trace_context=dict(tracing_headers) if tracing_headers else None,
            llm_config=llm_config,
            structured_result=structured_result,
            workspace_cwd=artifact_cwd,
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
        registry_allowed: bool = True,
        builtin_skills: list | None = None,
        headless: bool = False,
        output_schema: dict[str, Any] | None = None,
        compaction_enabled: bool = False,
        child_agent: bool = False,
        loop_name: str = "root",
        child_skill_layer: str | None = None,
        active_skill_id: str | None = None,
        active_skill_aliases: tuple[str, ...] = (),
    ) -> PromptBuildResult:
        session_skill_root = (
            self._session_skill_root_resolver(session_id)
            if self._session_skill_root_resolver is not None
            else Path(session_dir)
        )
        session_skill_display_root = (
            self._session_skill_display_root_resolver(session_id)
            if self._session_skill_display_root_resolver is not None
            else Path(session_dir)
        )
        session_skills = (
            self._skill_registry.get_session_skills(session_skill_root)
            if self._skill_registry is not None
            else []
        )
        if builtin_skills:
            seen_ids = {m.skill_id for m in builtin_skills}
            session_skills = list(builtin_skills) + [
                m for m in session_skills if m.skill_id not in seen_ids
            ]
        workspace_context = self._workspace_context(session_id)
        pending = self._pending_plugin_config_resolver(session_id) if self._pending_plugin_config_resolver else set()
        if pending:
            session_skills = [meta for meta in session_skills if not _is_plugin_projected_skill(meta, session_skill_root, pending)]
        if workspace_context.path_namespace == "native":
            trusted_plugin_names = (
                self._plugin_skill_names_resolver(session_id)
                if self._plugin_skill_names_resolver is not None
                else None
            )
            session_skills = [
                meta
                for meta in session_skills
                if not _is_plugin_projected_skill(
                    meta, session_skill_root, trusted_plugin_names
                )
            ]
        cwd_display = with_home_alias(workspace_context.tool_cwd)
        resolver = self._session_access_host_resolver
        access_host = resolver(session_id) if resolver is not None else None
        sandbox_ports = build_ports(
            self._session_manager,
            session_id,
            lambda _session_id: access_host,
        )
        from blade_agent.host.instructions.prompt_contribution import (
            build_instruction_inputs,
        )

        instruction_config, instruction_inline_sources = build_instruction_inputs(
            session_id=session_id,
            session_manager=self._session_manager,
            workspace=workspace_context,
            runtime=(
                self._instruction_runtime_resolver(session_id)
                if self._instruction_runtime_resolver is not None
                else None
            ),
        )
        prompt = self._prompt_builder.build_prompt(
            template=template,
            solution=solution,
            biz_role_id=biz_role_id,
            session_id=session_id,
            user_id=session_user_id,
            mode=mode,
            base_prompt=(DEFAULT_CHILD_AGENT_BASE_PROMPT if child_agent else
                         DEFAULT_BASE_PROMPT if registry_allowed else DEFAULT_NO_SKILL_BASE_PROMPT),
            tools=tools,
            skills=session_skills,
            cwd=cwd_display,
            runtime_home=workspace_context.runtime_home,
            path_namespace=workspace_context.path_namespace,
            user_workspace=Path(session_dir),
            session_skill_root=session_skill_root,
            session_skill_display_root=session_skill_display_root,
            compaction_enabled=compaction_enabled,
            sandbox_ports=sandbox_ports,
            request_origin=build_access_origin(access_host),
            headless=headless,
            is_child_agent=child_agent,
            loop_name=loop_name,
            child_skill_layer=child_skill_layer,
            active_skill_id=active_skill_id,
            active_skill_aliases=active_skill_aliases,
            output_schema=output_schema,
            instruction_config=instruction_config,
            instruction_inline_sources=instruction_inline_sources,
        )
        return prompt

    async def _maybe_snapshot_skill_files(
        self,
        session_id: str,
        session_info: Any,
        user_workspace: Path,
        key: str | None,
        *,
        history_store: Any = None,
    ) -> None:
        await maybe_snapshot_skill_files(
            session_manager=self._session_manager,
            session_id=session_id,
            session_info=session_info,
            user_workspace=user_workspace,
            key=key,
            history_store=history_store,
        )
