"""Host service assembly entrypoint."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import logging
import threading
import time
import uuid
from collections.abc import Awaitable, Callable, Sequence
from pathlib import Path
from typing import Any

from blade_agent.host.db import get_host_id
from blade_agent.core.events import EventHandler, emit
from blade_agent.core.protocols.execution import (
    EnvResolver,
    ExecutionRuntime,
)
from blade_agent.core.protocols.history import CheckpointGranularity
from blade_agent.core.protocols.llm import LLMClient as LLMClientProtocol
from blade_agent.core.protocols.tool_host import ToolApproval
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.core.tracing import (
    TRACE_CHAT_RUN_ID_HEADER,
    TRACE_SESSION_ID_HEADER,
    TRACE_SOURCE_HEADER,
    TracingLLMClient,
)

from ._async_io import run_async_cancellation_safe, run_sync_cancellation_safe
from ._chat_service import ChatService as _ChatService
from ._engine_background import EngineBackgroundMixin
from ._engine_computer import EngineComputerMixin
from ._engine_compaction import build_compactor_factory
from ._engine_helpers import (
    _latest_root_exchange_ids,
    _title_generation_locked,
    directory_content_fingerprint,
    EngineHelperMixin,
    extract_message_text,
    generate_conversation_followup,
    generate_review_summary_text,
    generate_session_title_from_message,
    prepare_builtin_skill_mount,
    prepare_sandbox_skill_mount,
)
from .network_env import NetworkEnvMonitor
from .sandbox import SandboxResourceLimits
from .sandbox.io_limits import SandboxIOLimits
from .worker_roles import prepare_once, sources_fingerprint
from ._engine_memory import EngineMemoryMixin
from ._engine_model_config import EngineModelConfigMixin
from ._engine_replay import EngineReplayMixin
from ._engine_runtime import EngineRuntimeMixin
from ._engine_session_create import EngineSessionCreateMixin
from ._engine_session_state import EngineSessionStateMixin
from ._engine_token_count import EngineTokenCountMixin
from ._engine_skills import EngineSkillMixin

from .execution import SessionExecutionRuntime
from .execution.workspace_lease import WorkspaceLeaseRegistry
from .fork_pause import ChildPauseState
from .fork_resume import ForkResumeMixin
from .llm import EngineConfig, PayloadLoggingLLMClient
from .memory import (
    LexicalMemoryService,
    Mem0Client,
    MemoryEngineConfig,
    MemoryService,
    MemoryStore,
    create_mem0_client,
    load_memory_backend_config,
)
from .orchestrator import (
    ChatOrchestrator,
    PromptBuilder,
    WorkspaceRuntimeContext,
    extract_plan_yaml_from_history_entries,
    load_tasks_from_plan_yaml,
)
from .paths import to_display_cwd
from .resources.mcp_app_context import MCPAppContextStore
from .resources.mcp_apps import MCPAppResources, MCPAppToolCalls
from .resources.plugin_catalog import PluginCatalog
from .resources.plugin_mcp_prompt import render_plugin_mcp_capabilities_prompt
from .resources.plugin_config import SandboxUserHomeChannel
from .resources.plugin_mcp_runtime import (
    PluginMCPRuntime,
    PluginMCPUnsupportedRuntimeError,
)
from .resources.runtime import ResourceRuntime
from .projections import ProjectionBuilder

from .session_asset_store import SessionAssetStore
from .session_skill_mutation import SessionSkillMutationCoordinator
from .sessions import (
    ModeId,
    PayloadLogStore,
    SessionInfo,
    SessionManager,
    is_daemon_backed,
)
from .sessions.chat_groups import ChatGroupStore
from .solutions import Solution, SolutionRegistry
from .skills import SkillRegistry
from .skills.builtin_source import builtin_skill_metas
from .skills.use_service import SkillUseService
from .tool_host import (
    ToolRegistry,
)
from .tracing import create_tracing_provider
from .user_profile import UserProfileProvider

logger = logging.getLogger(__name__)

# finalize_pending_session_title 撞见早期标题调用仍在飞时，最多等它这么久
# 再回落到自己发起标题生成——避免早期标题这次调用异常挂起（比如网络卡住、
# LLM 没有超时保护）时把整轮结束后的收尾任务也一起拖死。
_EARLY_TITLE_JOIN_TIMEOUT_SECONDS = 15.0


class Engine(
    EngineComputerMixin,
    ForkResumeMixin,
    EngineSkillMixin,
    EngineTokenCountMixin,
    EngineMemoryMixin,
    EngineModelConfigMixin,
    EngineReplayMixin,
    EngineSessionCreateMixin,
    EngineSessionStateMixin,
    EngineBackgroundMixin,
    EngineHelperMixin,
    EngineRuntimeMixin,
):
    def __init__(
        self,
        skill_source_paths: Sequence[Path],
        workspace_path: Path,
        config: EngineConfig,
        *,
        download_cache_path: Path | None = None,
        event_handler: EventHandler | None = None,
        prompt_builder: PromptBuilder | None = None,
        tool_approval: ToolApproval | None = None,
        llm_client: LLMClientProtocol | None = None,
        skill_registry: SkillRegistry | None = None,
        execution_runtime: ExecutionRuntime | None = None,
        session_manager: SessionManager | None = None,
        tool_registry: ToolRegistry | None = None,
        memory_store: MemoryStore | None = None,
        memory_service: MemoryService | None = None,
        memory_client: Mem0Client | None = None,
        chat_orchestrator: ChatOrchestrator | None = None,
        user_profile_provider: UserProfileProvider | None = None,
    ) -> None:
        engine_start = time.perf_counter()
        last_stage = engine_start

        def mark_stage(stage: str) -> None:
            nonlocal last_stage
            now = time.perf_counter()
            logger.info(
                "engine init stage %s finished in %.1f ms",
                stage,
                (now - last_stage) * 1000.0,
            )
            last_stage = now

        if isinstance(skill_source_paths, (str, Path)):
            skill_source_paths = [skill_source_paths]
        self._skill_source_paths = tuple(
            Path(path).resolve() for path in skill_source_paths
        )
        self._download_cache_path = (
            Path(download_cache_path).resolve()
            if download_cache_path is not None
            else None
        )
        self._workspace = Path(workspace_path).resolve()
        self._config = config
        # Plan-progress model; apply_model_configs replaces it with the resolved one.
        self._plan_progress_profile = config.fast_profile()
        self._user_profile_provider = user_profile_provider
        self._user_profile_subject_resolver: Callable[[str], str | None] | None = None
        # 管理员配的沙盒资源上限。刻意不放进 _config：保存模型配置会整体替换 _config，
        # 基线是启动时的配置，放进去会被静默改回默认值。
        self._sandbox_limits = SandboxResourceLimits()
        self._sandbox_io_limits_reader: Callable[[], SandboxIOLimits | None] | None = None
        self._event_handler = event_handler
        self._default_model_resolver: Callable[[str], str | None] | None = None
        self._session_model_resolver: Callable[[str, str | None], str] | None = None
        self._workspace.mkdir(parents=True, exist_ok=True)
        self._session_asset_store = SessionAssetStore(
            self._workspace / "session-assets" / "solutions"
        )
        mark_stage("basic_paths")

        profile = self._initialize_model_config(config)
        self._session_manager = session_manager or SessionManager(
            self._workspace, default_model=profile.config_id or profile.model
        )
        self._chat_group_store = ChatGroupStore(self._workspace)
        self._payload_log_store = PayloadLogStore.for_workspace(self._workspace)
        mark_stage("session_and_payload_stores")
        self._llm = llm_client or self._build_runtime_llm()
        self._llm = PayloadLoggingLLMClient(self._llm, self._payload_log_store)
        tracing_provider = create_tracing_provider()
        if tracing_provider is not None:
            self._llm = TracingLLMClient(self._llm, tracing_provider)
        self._tracing_provider = tracing_provider
        mark_stage("llm_and_tracing")
        self._skill_registry = skill_registry or SkillRegistry(
            source_paths=self._skill_source_paths,
            download_cache_path=self._download_cache_path,
        )
        self._builtin_skills = builtin_skill_metas(config)
        mark_stage("skill_registry")
        self._solution_registry_generation = 0
        self._solution_sync_lock = threading.RLock()
        self._session_skill_mutations = SessionSkillMutationCoordinator()
        self._staged_solution_roots: dict[Path, Path] = {}
        # session-scoped solutions:create_session(... session_solution=...) 写入,
        # 避免 reload_solution_registry() 丢掉草稿,也不让一个用户的草稿进
        # 全局 registry 影响其他用户。key 是 session_id(就是新建出来的那个)。
        self._session_local_solutions: dict[str, Solution] = {}
        self._solution_registry = SolutionRegistry.scan_builtin(
            skill_registry=self._skill_registry,
        )
        self._session_manager.migrate_solution_identities(
            self._solution_registry.ids(),
        )
        mark_stage("solution_registry")
        # Shared, user-independent mounts: exactly one worker prepares each and
        # the rest reuse its result. See host/worker_roles.py for why. The
        # assignment is what every worker needs, so it reads the return value
        # rather than relying on `prepare` running here -- a non-owner never
        # runs it, and a field left unset would fail far from this line.
        # Both preparations are keyed on their sources. Without that key a
        # marker left in the workspace volume by an earlier container run would
        # satisfy every worker on the next start, so nobody would wait while
        # the owner rebuilt from changed sources.
        self._sandbox_skills_root = prepare_once(
            workspace_root=self._workspace,
            key="sandbox-skill-sources",
            prepare=lambda: prepare_sandbox_skill_mount(
                self._workspace,
                self._skill_source_paths,
                self._skill_registry,
            ),
            fingerprint_of=lambda: sources_fingerprint(self._skill_source_paths),
        )
        builtin_skill_sources = tuple(
            meta.source_dir
            for meta in self._builtin_skills
            if meta.source_dir is not None
        )
        self._sandbox_builtin_skills_root = prepare_once(
            workspace_root=self._workspace,
            key="builtin-skills",
            prepare=lambda: prepare_builtin_skill_mount(
                self._workspace, builtin_skill_sources
            ),
            fingerprint_of=lambda: sources_fingerprint(builtin_skill_sources),
        )
        mark_stage("prepare_sandbox_skill_mount")
        self._execution_runtime: ExecutionRuntime = (
            execution_runtime
            or SessionExecutionRuntime(
                self._workspace,
                session_dir_resolver=self._session_manager.sandbox_workspace_for_session,
                workspace_display_resolver=self._session_manager.workspace_display_path,
                runtime_state_dir_resolver=self._session_manager.runtime_state_dir,
                sandbox_provider_factory=lambda root, session_id: (
                    self._create_sandbox_provider(
                        root=root,
                        session_id=session_id,
                    )
                ),
                bg_root_resolver=self._session_manager.bg_logs_dir,
                sandbox_max_pipe_capture_bytes=config.sandbox_max_pipe_capture_bytes,
            )
        )
        self._workspace_leases = WorkspaceLeaseRegistry()
        mark_stage("execution_runtime")
        # 插件 / 工作流 / Hook 运行时:唯一入口对象(设计文档 §3.1)
        self._resources = ResourceRuntime(
            runtime_state_dir=self._session_manager.runtime_state_dir,
            runtime_state_display_path=self._session_manager.runtime_state_display_path,
            resource_meta_dir=self._session_manager.resource_meta_dir,
            resource_cache_dir=self._session_manager.resource_cache_dir,
            execution_runtime=self._execution_runtime,
            token_for=self._resolve_account_sync_token,
            plugin_selection=self._session_manager.index.get_plugin_selection,
            select_plugin=self._session_manager.index.set_plugin_selected,
            plugin_mutation=self._session_manager.index.run_plugin_mutation,
            prepare_session=self._prepare_plugin_session,
            prepare_mcp=lambda sid, name, package: self._plugin_mcp.prepare_plugin(sid, name, package),
            forget_mcp=lambda sid: self._plugin_mcp.forget_session(sid),
            plugin_config_channel=self._plugin_config_channel,
            plugin_config_lock_root=self._plugin_config_lock_root,
            plugin_catalog=PluginCatalog(
                cache_root_for=self._plugin_catalog_cache_root,
            ),
            env_for=lambda session_id: self._resolve_tool_env(session_id, None),
            spawn_fork=self._spawn_fork_agent,
            invalidate_skills=self._skill_registry.invalidate_session_skills,
            is_daemon_session=self._is_daemon_session,
            session_skill_mutation=self.run_session_skill_mutation,
        )
        self._plugin_mcp = PluginMCPRuntime(
            runtime_for=self._instruction_runtime_for_session,
            runtime_root=self._session_plugin_runtime_root,
            state_dir=lambda sid: self._session_manager.resource_meta_dir(sid) / "plugin-mcp",
            mutation=lambda sid, operation: self._session_manager.index.run_plugin_mutation(sid, operation),
        )
        self._mcp_app_resources = MCPAppResources(
            mcp_runtime=self._plugin_mcp,
            state_dir=lambda sid: self._session_manager.resource_meta_dir(sid) / "mcp-apps",
            mutate_state=lambda sid, operation: self._session_manager.index.run_plugin_mutation(sid, operation),
        )
        self.mcp_app_tool_calls = MCPAppToolCalls(
            mcp_runtime=self._plugin_mcp,
            state_dir=lambda sid: self._session_manager.resource_meta_dir(sid) / "mcp-apps",
            mutate_state=lambda sid, operation: self._session_manager.index.run_plugin_mutation(sid, operation),
        )
        self._mcp_app_context = MCPAppContextStore(
            state_dir=lambda sid: self._session_manager.resource_meta_dir(sid) / "mcp-apps-context",
            mutate_state=lambda sid, operation: self._session_manager.index.run_plugin_mutation(sid, operation),
            card=self._mcp_app_resources.card,
        )
        self._plan_trackers: dict[str, Any] = {}
        self._active_registry_tokens: dict[str, str] = {}
        self._fork_pause_registry: dict[str, ChildPauseState] = {}
        self._tool_registry = tool_registry or ToolRegistry()
        mark_stage("tool_registry")
        self._memory_store = memory_store
        if self._memory_store is None:
            self._memory_store = MemoryStore(self._workspace / ".sessions.db")
        self._memory_service = memory_service
        if self._memory_service is None:
            if memory_client is None:
                memory_config = load_memory_backend_config(
                    config.memory_config_path,
                    workspace=self._workspace,
                )
                if memory_config.mode != "lexical" and memory_config.vector_configured:
                    # Keep Chroma next to the session SQLite database lifecycle instead
                    # of exposing another deployment knob.
                    chroma_path = self._workspace / ".memory" / "chroma"
                    memory_client = create_mem0_client(
                        MemoryEngineConfig(
                            chroma_path=chroma_path,
                            chroma_collection=memory_config.vector.collection,
                            llm_model=config.model,
                            llm_api_key=config.api_key,
                            llm_base_url=config.base_url,
                            embedding_provider=memory_config.vector.provider,
                            embedding_model=memory_config.vector.model,
                            embedding_base_url=memory_config.vector.base_url,
                            embedding_api_key=memory_config.vector.resolved_api_key,
                            embedding_dims=memory_config.vector.dims,
                        )
                    )
                elif memory_config.mode == "vector":
                    raise RuntimeError(
                        "memory config mode is vector, but vector.provider/vector.model is missing"
                    )
                else:
                    self._memory_service = LexicalMemoryService(
                        store=self._memory_store,
                        min_score=memory_config.lexical.min_score,
                    )
            if self._memory_service is None:
                if memory_client is None:
                    raise RuntimeError("memory service initialization failed")
                self._memory_service = MemoryService(
                    store=self._memory_store,
                    client=memory_client,
                )
        mark_stage("memory")
        self._env_resolver: EnvResolver | None = None
        self._session_api_key_resolver: Callable[[str], str | None] | None = None
        self._session_access_host_resolver: Callable[[str], Any | None] | None = None
        self._session_create_callback: Callable[[str, str | None], None] | None = None
        if tool_registry is None:
            self._register_builtin_providers(self._execution_runtime)
        mark_stage("builtin_tool_providers")
        self._skill_use_service: SkillUseService | None = None
        if isinstance(self._execution_runtime, ExecutionRuntime):
            self._skill_use_service = SkillUseService(
                self._skill_registry,
                self._execution_runtime,
                runtime_resolver=getattr(
                    self._execution_runtime, "runtime_for_session", None
                ),
                session_workspace_resolver=self._session_manager.sandbox_workspace_for_session,
                session_skill_root_resolver=self._session_manager.sandbox_skill_root,
                session_skill_display_root_resolver=self._session_skill_display_root,
                memory_store=self._memory_store,
                user_id_resolver=self._resolve_session_user_id,
                memory_enabled_resolver=self._is_session_memory_enabled,
                registry_token_resolver=self._resolve_session_registry_token,
                registry_allowed_resolver=self._is_registry_allowed,
                on_first_skill_use=self._maybe_bind_first_skill,
                hook_runner_resolver=self._resources.hook_runner_for,
                env_resolver=self._resolve_tool_env,
                event_handler_resolver=self._event_handler_for_session,
                builtin_skills=self._builtin_skills,
                builtin_skills_resolver=self._builtin_skills_for_session,
                session_skill_mutation=self.run_session_skill_mutation_async,
            )
        mark_stage("skill_use_service")
        self._pending_user_message_drainer: (
            Callable[[str], Callable[[], list[str]]] | None
        ) = None
        self._pending_session_titles: dict[str, dict[str, Any]] = {}
        # 早期标题生成（消息一发出就异步跑）按 session 去重：第一轮任务在它
        # 的标题请求完成前用户又发了第二条消息，两次请求会竞态，谁的 LLM
        # 响应先回来谁就赢——可能永久用追问内容命名会话。同一个 session
        # 同时只允许一个早期标题生成任务在飞。
        self._pending_early_titles: dict[str, asyncio.Event] = {}
        self._pending_memory_extractions: dict[str, dict[str, Any]] = {}
        self._memory_review_tasks: dict[tuple[str, str], asyncio.Task[None]] = {}
        self._memory_review_sleep = asyncio.sleep
        self._session_event_handlers: dict[str, EventHandler] = {}
        self._background_wakeup_tasks: dict[str, asyncio.Task[None]] = {}
        self._network_monitor = NetworkEnvMonitor()
        self._prompt_builder = prompt_builder or PromptBuilder(
            network_env_getter=lambda: self._network_monitor.current,
            services_getter=lambda: self._network_monitor.services,
            agent_name=config.agent_name,
            agent_identity=config.agent_identity,
        )
        mark_stage("prompt_builder")
        self._chat_orchestrator = chat_orchestrator or ChatOrchestrator(
            llm=self._llm,
            session_manager=self._session_manager,
            tool_registry=self._tool_registry,
            prompt_builder=self._prompt_builder,
            skill_registry=self._skill_registry,
            solution_registry=self._solution_registry,
            # 把 session-local solution 访问入口暴露给 orchestrator,
            # 让 _run_chat 优先读 create_session 写入的草稿,
            # 而不是被 reload_solution_registry() 之后又被 .get 拿空。
            session_solution_resolver=self.get_session_solution,
            memory_store=self._memory_store,
            memory_service=self._memory_service,
            tool_approval=tool_approval,
            default_enable_thinking=profile.enable_thinking,
            default_max_turns=config.max_turns,
            context_window=profile.context_window,
            event_handler=event_handler,
            plan_progress_profile=self._plan_progress_profile,
            profile=profile,
            model_profile_resolver=self.resolve_model_profile,
            background_task_drainer=self._build_background_task_drainer(),
            pending_user_message_drainer=self._build_pending_user_message_drainer(),
            on_bg_complete=self._on_background_task_completed,
            set_plan_tracker=self.set_plan_tracker,
            tracing_provider=tracing_provider,
            compactor_factory=build_compactor_factory(
                session_manager=self._session_manager,
                llm=self._llm,
                profile=profile,
                compaction_ratio=config.compaction_ratio,
                event_handler=self._event_handler,
                profile_resolver=self.resolve_model_profile,
            ),
            session_llm_factory=self._get_session_llm,
            compaction_ratio=config.compaction_ratio,
            env_resolver=self._resolve_tool_env,
            sandbox_agents_md_resolver=getattr(
                self._execution_runtime, "sandbox_agents_md_for_session", None
            ),
            builtin_skills=self._builtin_skills,
            builtin_skills_resolver=self._prompt_builtin_skills_for_session,
            session_access_host_resolver=self._resolve_session_access_host,
            workspace_context_resolver=self._workspace_context_for_session,
            workspace_runtime_rebinder=self.rebind_session_workspace,
            session_skill_root_resolver=self._session_manager.sandbox_skill_root,
            plugin_skill_names_resolver=self._resources.plugin_skill_names,
            pending_plugin_config_resolver=self._resources.pending_plugin_config,
            session_skill_display_root_resolver=self._session_skill_display_root,
            user_profile_provider=self._user_profile_provider,
            user_profile_subject_resolver=self._resolve_user_profile_subject,
            instruction_runtime_resolver=self._instruction_runtime_for_session,
            display_name_resolver=self.display_name_for_tool,
            hook_runner_factory=self._resources.hook_runner_for,
            pre_chat_hook=self._pre_chat_resource_sync,
            group_instruction_resolver=self._group_instruction_for_session,
        )
        if chat_orchestrator is None:
            self._chat_orchestrator.set_plugin_mcp_capabilities_resolver(
                self.render_session_plugin_mcp_capabilities
            )
            self._chat_orchestrator.set_mcp_app_context_resolver(
                self.render_session_mcp_app_context
            )
        mark_stage("chat_orchestrator")
        self.chat = _ChatService(self)
        self._projection_builder_factory = lambda session_id: ProjectionBuilder(
            self.display_name_for_tool,
            sequence_provider=lambda: self._session_manager.next_sequence(session_id),
        )
        logger.info(
            "engine init finished in %.1f ms",
            (time.perf_counter() - engine_start) * 1000.0,
        )

    def _build_pending_user_message_drainer(
        self,
    ) -> Callable[[str], Callable[[], list[str]]]:
        return lambda sid: (
            self._pending_user_message_drainer(sid)
            if self._pending_user_message_drainer
            else lambda: []
        )

    def _instruction_runtime_for_session(self, session_id: str) -> Any | None:
        runtime_for_session = getattr(
            self._execution_runtime, "runtime_for_session", None
        )
        runtime = (
            runtime_for_session(session_id)
            if callable(runtime_for_session)
            else self._execution_runtime
        )
        return runtime if callable(getattr(runtime, "run_command", None)) else None

    def _group_instruction_for_session(
        self, session_id: str
    ) -> tuple[str, str] | None:
        info = self._session_manager.index.get(session_id)
        group_id = (
            getattr(info, "chat_group_id", None) if info is not None else None
        )
        if not group_id or not getattr(info, "user_id", None):
            return None
        group = self._chat_group_store.get(
            str(group_id), getattr(info, "user_id", None)
        )
        if group is None:
            return None
        return group.id, group.instructions

    @property
    def resources(self) -> ResourceRuntime:
        return self._resources

    @property
    def plugin_mcp(self) -> PluginMCPRuntime:
        return self._plugin_mcp

    @property
    def mcp_app_context(self) -> MCPAppContextStore:
        return self._mcp_app_context

    def render_session_mcp_app_context(self, session_id: str) -> str | None:
        """给 ChatOrchestrator 的 mcp_app_context_resolver。

        App 保存的状态是参考数据，不是指令；没有保存过任何状态的会话返回 None，
        投影器按 Absent 处理。读取失败不伪装成空状态。
        """
        return self._mcp_app_context.snapshot(session_id) or None

    def render_session_plugin_mcp_capabilities(self, session_id: str) -> str | None:
        """给 ChatOrchestrator 的 plugin_mcp_capabilities_resolver。

        数据源只有两个：会话数据库的插件选择 + 沙盒 MCP snapshot(#2276)。
        daemon-backed session 不投影任何入口（沙盒-only 执行后端门禁，见
        ``PluginMCPRuntime._sandbox_runtime``），选择为空或没有对应 state 时
        返回 ``None`` 让投影器按 Absent 处理。瞬时读不到 snapshot（执行环境
        短暂不可用）返回 unavailable 哨兵，投影器保留上一版而不写 removal；
        选择本身失败只静默降级为空，绝不让提示词构造把插件状态异常放大成
        聊天错误。
        """
        if self._is_daemon_session(session_id):
            return None
        if self._resources is None:
            return None
        try:
            selected = self._resources.selected_plugins(session_id)
        except (RuntimeError, KeyError, ValueError):
            # 含会话行不存在（get_plugin_selection 的 ValueError）：静默降级为空。
            return None
        if not selected:
            return None
        try:
            states = self._plugin_mcp.snapshot(session_id)
        except PluginMCPUnsupportedRuntimeError:
            # 运行时不支持插件 MCP：不投影入口，也不回落到别的执行后端。
            return None
        except ValueError:
            # 执行环境不可用等瞬时问题：保留上一版投影，不当作“已取消”。
            from .prompting.builtin.plugin_mcp import _PLUGIN_MCP_UNAVAILABLE

            return _PLUGIN_MCP_UNAVAILABLE
        return render_plugin_mcp_capabilities_prompt(states, selected=selected)

    def _session_plugin_runtime_root(self, session_id: str) -> str:
        from pathlib import PurePosixPath, PureWindowsPath

        skills = self._session_skill_display_root(session_id)
        path_type = PureWindowsPath if PureWindowsPath(skills).drive else PurePosixPath
        return str(path_type(skills).parent)

    @property
    def tool_registry(self) -> ToolRegistry:
        return self._tool_registry

    @property
    def session_manager(self) -> SessionManager:
        return self._session_manager

    @property
    def session_asset_store(self) -> SessionAssetStore:
        return self._session_asset_store

    @property
    def memory_store(self) -> MemoryStore | None:
        return self._memory_store

    @property
    def memory_service(self) -> MemoryService | None:
        return self._memory_service

    @property
    def runtime_services(self) -> Any:
        from .orchestrator.runtime_services import RuntimeQueryServices
        return RuntimeQueryServices(self)

    @property
    def chat_orchestrator(self) -> ChatOrchestrator:
        return self._chat_orchestrator

    @property
    def skill_registry(self) -> SkillRegistry:
        return self._skill_registry

    @property
    def skill_use_service(self) -> SkillUseService | None:
        return self._skill_use_service

    @property
    def builtin_skills_mount_root(self) -> Path:
        """启动时铺好的 builtin 技能宿主目录（沙盒 bind-mount 与 daemon 推送同源）。"""
        return self._sandbox_builtin_skills_root

    def builtin_skills_fingerprint(self) -> str:
        """builtin 技能内容指纹，用于 daemon provisioning 去重。首次调用后缓存。"""
        cached = getattr(self, "_builtin_skills_fingerprint_cache", None)
        if cached is not None:
            return cached
        fingerprint = directory_content_fingerprint(self._sandbox_builtin_skills_root)
        self._builtin_skills_fingerprint_cache = fingerprint
        return fingerprint

    @property
    def model(self) -> str:
        return self._config.model

    @property
    def sandbox_limits(self) -> SandboxResourceLimits:
        return self._sandbox_limits

    def apply_sandbox_limits(self, limits: SandboxResourceLimits) -> None:
        """管理员保存「设置 → 运行时」的沙盒资源上限后调用。

        对新建的沙盒立即生效；已经在跑的持久容器会在下次复用时被
        ``_ensure_persistent_resource_limits`` 补齐，不需要重启后端。
        """
        self._sandbox_limits = limits

    def set_sandbox_io_limits_reader(
        self, reader: Callable[[], SandboxIOLimits | None]
    ) -> None:
        """Read current persisted IO policy across workers; invoked off the event loop."""
        self._sandbox_io_limits_reader = reader

    async def run_self_test(self) -> dict[str, Any]:
        from .self_test import run_engine_self_test

        return await run_engine_self_test(self)

    def display_name_for_tool(self, runtime_name: str) -> str:
        spec = self._tool_registry.get_tool_spec(runtime_name)
        if spec is not None:
            return spec.display_name
        resolved = self._tool_registry.resolve_from_llm(runtime_name)
        if resolved:
            spec = self._tool_registry.get_tool_spec(resolved)
            if spec is not None:
                return spec.display_name
        return runtime_name.split(":", 1)[-1]

    def set_daemon_deps(
        self,
        *,
        daemon_registry: Any,
        daemon_store: Any,
        session_runtime_index: Any,
        native_pending_request_invalidator: Callable[[str], None] | None = None,
    ) -> None:
        """由 server 层注入 daemon 相关依赖，使 _create_sandbox_provider 能路由到 daemon。"""
        self._daemon_registry = daemon_registry
        self._daemon_store = daemon_store
        self._session_runtime_index = session_runtime_index
        self._native_pending_request_invalidator = native_pending_request_invalidator
        self._session_manager.set_workspace_host_path_resolver(
            self._workspace_host_path_for_runtime
        )

    def _workspace_host_path_for_runtime(
        self,
        session_id: str,
        runtime_path: str,
    ) -> Path | None:
        """Return a stable server-side identity for a daemon-native workspace."""
        sri = getattr(self, "_session_runtime_index", None)
        binding = sri.get(session_id) if sri is not None else None
        if binding is None or not is_daemon_backed(binding.runtime_type):
            return None
        identity = f"{binding.daemon_id or ''}\0{runtime_path}".encode()
        digest = hashlib.sha256(identity).hexdigest()[:24]
        return self._session_manager.workspace / ".daemon-workspaces" / digest

    def rebind_session_workspace(self, session_id: str) -> bool:
        """Refresh a cached runtime after the authoritative workspace changes."""
        rebind = getattr(self._execution_runtime, "rebind_cached_runtime", None)
        return bool(rebind(session_id)) if callable(rebind) else False

    def set_account_pat_resolver(
        self, resolver: Callable[[str], Awaitable[str | None]] | None
    ) -> None:
        """Server 组合层注入:按 user_id 解析持久 PAT(Host 不得反向依赖 Server)。"""
        self._account_pat_resolver = resolver

    def set_solution_import_token_resolver(
        self, resolver: Callable[[str], str | None] | None
    ) -> None:
        """Resolve a user's saved Hub token for session creation without a request."""
        self._solution_import_token_resolver = resolver

    def set_connected_computers_resolver(
        self, resolver: Callable[[str], str | None] | None
    ) -> None:
        self._connected_computers_resolver = resolver
        self._chat_orchestrator.set_connected_computers_resolver(resolver)

    async def _resolve_account_sync_token(self, session_id: str) -> str | None:
        """AccountSync 用:后台/无请求路径触发,不能借聊天轮次里那份临时 token。

        ``_resolve_session_registry_token`` 读的是 ``_active_registry_tokens``——那份
        缓存只在一轮 chat 的作用域内存在(见 ``_scoped_registry_token``),AccountSync
        是去抖后台任务,经常在触发它的那轮已经结束后才真正跑,届时缓存早被清空,
        同步会静默变成空操作。持久 PAT 属于 Server 层的凭据体系,这里只用注入的
        resolver(见 ``set_account_pat_resolver``);没注入(Host 单独使用)时同步安静跳过。
        """
        resolver = getattr(self, "_account_pat_resolver", None)
        if resolver is None:
            return None
        user_id = self._resolve_session_user_id(session_id)
        if not user_id:
            return None
        return await resolver(user_id)

    async def _prepare_plugin_session(self, session_id: str) -> None:
        """Resolve the authenticated session's authoritative HOME before plugin IO."""
        user_id = self._resolve_session_user_id(session_id)
        if not user_id:
            raise ValueError("会话不存在")
        await self.ensure_user_home_async(user_id)

    def _plugin_config_channel(self, session_id: str) -> SandboxUserHomeChannel | None:
        """The session's real Home file channel, or None when it has none.

        Plugin configuration lives in the user's Home as the *sandbox* sees it:
        a container-absolute path through the session runtime works whether that
        Home is a host bind mount or a persistent volume, and never falls back
        to a same-named host directory the container cannot see.
        """
        runtime_index = getattr(self, "_session_runtime_index", None)
        binding = runtime_index.get(session_id) if runtime_index is not None else None
        if binding is not None and is_daemon_backed(binding.runtime_type):
            # 插件 MCP 本身在 daemon 会话上就是 unsupported,配置沿用同一结论。
            return None
        try:
            runtime = self._execution_runtime.runtime_for_session(session_id)
        except Exception:
            logger.warning(
                "plugin config channel unavailable for session %s", session_id, exc_info=True
            )
            return None
        return SandboxUserHomeChannel(runtime)

    def _plugin_config_lock_root(self, session_id: str) -> Path | None:
        user_id = self._resolve_session_user_id(session_id)
        if not user_id:
            return None
        return self._session_manager.index.user_plugin_lock_root(user_id)

    def _plugin_catalog_cache_root(self, user_id: str) -> Path:
        """账号级插件包缓存根:目录不依赖会话,所以按用户 Home 归置。

        catalog 只用它的缓存侧(``plugin_cache_root``),不会解析会话 store、
        不会启动沙盒或读用户配置。
        """
        return self._session_manager.local_user_home(user_id) / ".blade" / "plugin-cache"

    async def _pre_chat_resource_sync(self, session_id: str) -> None:
        """每轮开始触发账号资源同步。

        会话**首次**同步给一个有界的前台机会(≤3s):否则新会话的第一轮永远在
        空 hook 仓上构造 HookRunner,账号安装的 deny/审计 hook 对整个首轮失效。
        之后的轮次照旧后台去抖,Hub 不进用户等待路径。
        """
        sync = self._resources.sync
        if sync.state(session_id).last_run == 0.0:
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(
                    asyncio.shield(sync.run_now(session_id)), timeout=3
                )
            return
        sync.ensure(session_id)

    def _is_daemon_session(self, session_id: str) -> bool:
        sri = getattr(self, "_session_runtime_index", None)
        binding = sri.get(session_id) if sri is not None else None
        return binding is not None and binding.runtime_type == "daemon"

    def _builtin_skills_for_session(self, session_id: str) -> list[Any]:
        """会话实际可用的 builtin skill 集合，不做 daemon 路径改写。

        提示词展示（_prompt_builtin_skills_for_session）和技能解析/搜索/加载
        （SkillUseService 的 builtin_skills_resolver）共用这份过滤结果，避免
        "改了提示词入口漏了 UseSkill/search 入口"——daemon 运行时没有 browserd
        （session_browser._browserd_base 对 daemon 会话直接 404），过滤掉
        sandbox-browser（user-browser 不依赖 browserd，不受影响）不能只在
        提示词层做，否则 daemon 会话还是能通过 UseSkill/search 拿到它。
        """
        sri = getattr(self, "_session_runtime_index", None)
        binding = sri.get(session_id) if sri is not None else None
        if binding is not None and is_daemon_backed(binding.runtime_type):
            return [
                meta
                for meta in self._builtin_skills
                if meta.dir_name != "sandbox-browser"
            ]
        return list(self._builtin_skills)

    def _prompt_builtin_skills_for_session(self, session_id: str) -> list[Any]:
        sri = getattr(self, "_session_runtime_index", None)
        binding = sri.get(session_id) if sri is not None else None
        if binding is not None and is_daemon_backed(binding.runtime_type):
            # builtin 已由 provisioning 铺到 daemon 的 <blade_home>/.agents/skills；
            # 提示词需给出 daemon 原生路径。拿不到 blade_home（离线）时安全降级为空。
            blade_home = self._daemon_blade_home(
                binding.daemon_id,
                initial_workspace=getattr(binding, "blade_home", None),
            )
            if not blade_home:
                return []
            from dataclasses import replace

            from .sandbox.daemon_provider import daemon_native_path

            return [
                replace(
                    meta,
                    md_path=daemon_native_path(
                        blade_home, ".agents", "skills", meta.dir_name, "SKILL.md"
                    ),
                )
                for meta in self._builtin_skills_for_session(session_id)
            ]
        return self._builtin_skills_for_session(session_id)

    def _daemon_blade_home(
        self, daemon_id: str | None, *, initial_workspace: str | None = None
    ) -> str:
        registry = getattr(self, "_daemon_registry", None)
        connection = (
            registry.get(daemon_id) if registry is not None and daemon_id else None
        )
        blade_home = (getattr(connection, "blade_home", None) or "").strip()
        if blade_home:
            return blade_home
        if initial_workspace:
            from .sandbox.daemon_provider import daemon_native_path, daemon_session_home

            return daemon_native_path(daemon_session_home(initial_workspace), ".blade")
        store = getattr(self, "_daemon_store", None)
        instance = store.get_instance(daemon_id) if store is not None and daemon_id else None
        return (getattr(instance, "blade_home", None) or "").strip()

    def _session_skill_display_root(self, session_id: str) -> str:
        sri = getattr(self, "_session_runtime_index", None)
        binding = sri.get(session_id) if sri is not None else None
        if binding is not None and is_daemon_backed(binding.runtime_type):
            blade_home = self._daemon_blade_home(
                binding.daemon_id,
                initial_workspace=getattr(binding, "blade_home", None),
            )
            if blade_home:
                from .sandbox.daemon_provider import daemon_native_path

                return daemon_native_path(
                    blade_home,
                    "runtime",
                    session_id,
                    "skills",
                )
            return ""
        return str(
            self._session_manager.runtime_state_display_path(session_id) / "skills"
        )

    def ensure_daemon_session_path(self, session_id: str) -> None:
        """如果 session 绑定了 daemon，提前注册展示路径。"""
        sri = getattr(self, "_session_runtime_index", None)
        if sri is None:
            return
        binding = sri.get(session_id)
        if binding is None or not is_daemon_backed(binding.runtime_type):
            return
        from .paths import register_daemon_session_path

        register_daemon_session_path(
            session_id,
            self._session_manager.workspace_display_path(session_id),
        )

    def _workspace_context_for_session(
        self, session_id: str
    ) -> WorkspaceRuntimeContext:
        host_path = self._session_manager.sandbox_workspace_for_session(session_id)
        sri = getattr(self, "_session_runtime_index", None)
        binding = sri.get(session_id) if sri is not None else None
        if binding is not None and is_daemon_backed(binding.runtime_type):
            registry = getattr(self, "_daemon_registry", None)
            connection = (
                registry.get(binding.daemon_id)
                if registry is not None and binding.daemon_id
                else None
            )
            runtime_home = (
                getattr(connection, "user_home", None) or ""
            ).strip() or None
            return WorkspaceRuntimeContext(
                host_path=host_path,
                tool_cwd=self._session_manager.workspace_display_path(session_id),
                lease_binding=f"daemon:{binding.daemon_id or ''}",
                validate_host_path=False,
                runtime_home=runtime_home,
                path_namespace="native",
            )
        return WorkspaceRuntimeContext(
            host_path=host_path,
            tool_cwd=to_display_cwd(host_path),
            lease_binding="sandbox",
            validate_host_path=True,
        )

    def set_event_handler(self, event_handler: EventHandler | None) -> None:
        self._event_handler = event_handler
        self._chat_orchestrator.set_event_handler(event_handler)

    def _get_plan_tracker(self, session_id: str) -> Any | None:
        return self._plan_trackers.get(session_id)

    def set_plan_tracker(self, session_id: str, tracker: Any | None) -> None:
        if tracker is None:
            self._plan_trackers.pop(session_id, None)
            return
        self._plan_trackers[session_id] = tracker

    async def run_manual_compaction(
        self,
        session_id: str,
        *,
        event_handler: EventHandler | None = None,
        wait: bool = True,
    ) -> Any:
        return await self._chat_orchestrator.run_manual_compaction(
            session_id,
            event_handler=event_handler,
            wait=wait,
        )

    def answer_agent_question(
        self, session_id: str, agent_id: str, answer: str
    ) -> None:
        self._get_existing_modern_session(session_id)
        self._session_manager.history_store(session_id).append(
            {
                "kind": "ask_user_answer",
                "loop_name": "root",
                "data": {"agent_id": agent_id, "answer": answer},
            }
        )

    def get_tasks(
        self,
        session_id: str,
        *,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]:
        store = self._session_manager.history_store(session_id)
        plan_yaml = extract_plan_yaml_from_history_entries(
            store.entries(branch_tip=branch_tip)
        )
        return load_tasks_from_plan_yaml(plan_yaml)

    def get_mode(self, session_id: str, *, branch_tip: str | None = None) -> str:
        return self._session_manager.get_mode(session_id, branch_tip=branch_tip)

    async def switch_mode(
        self,
        session_id: str,
        target_mode: ModeId | str,
        *,
        event_handler: EventHandler | None = None,
    ) -> dict[str, Any]:
        self._get_existing_modern_session(session_id)
        history = await asyncio.to_thread(self._session_manager.history_store, session_id)
        current_mode = ModeId(str((await asyncio.to_thread(self.get_mode, session_id))))
        resolved_target = ModeId(str(target_mode))
        self._remember_session_event_handler(session_id, event_handler)
        if current_mode == resolved_target:
            return {
                "changed": False,
                "from": current_mode,
                "to": resolved_target,
            }

        result: dict[str, Any] = {}
        if current_mode == ModeId.PLANNING:
            result = await self.finalize_planning(session_id, history, event_handler)

        entry_id = history.append(
            {
                "kind": "mode_change",
                "loop_name": "root",
                "data": {
                    "from": current_mode,
                    "to": resolved_target,
                },
            }
        )
        emit(
            event_handler or self._event_handler,
            "mode:change",
            session_id,
            loop_name="root",
            entry_id=entry_id,
            **{"from": current_mode, "to": resolved_target},
        )
        return {
            **result,
            "changed": True,
            "from": current_mode,
            "to": resolved_target,
        }

    def enter_planning_mode(
        self,
        session_id: str,
        *,
        event_handler: EventHandler | None = None,
    ) -> None:
        current_mode = ModeId(str(self.get_mode(session_id)))
        if current_mode == ModeId.PLANNING:
            return
        self._remember_session_event_handler(session_id, event_handler)
        history = self._session_manager.history_store(session_id)
        entry_id = history.append(
            {
                "kind": "mode_change",
                "loop_name": "root",
                "data": {
                    "from": current_mode,
                    "to": ModeId.PLANNING,
                },
            }
        )
        emit(
            event_handler or self._event_handler,
            "mode:change",
            session_id,
            loop_name="root",
            entry_id=entry_id,
            **{"from": current_mode, "to": ModeId.PLANNING},
        )
        emit(
            event_handler or self._event_handler,
            "planning:enter",
            session_id,
            loop_name="root",
        )

    async def exit_planning_mode(
        self,
        session_id: str,
        *,
        event_handler: EventHandler | None = None,
    ) -> dict[str, Any]:
        result = await self.switch_mode(
            session_id,
            ModeId.EXECUTING,
            event_handler=event_handler,
        )
        if result.get("changed"):
            emit(
                event_handler or self._event_handler,
                "planning:exit",
                session_id,
                loop_name="root",
            )
        return result

    def list_checkpoints(
        self,
        session_id: str,
        *,
        branch_tip: str | None = None,
        granularity: CheckpointGranularity = CheckpointGranularity.USER_MESSAGE,
    ) -> dict[str, Any]:
        store = self._session_manager.history_store(session_id)
        checkpoints = store.list_checkpoints(
            granularity=granularity,
            branch_tip=branch_tip,
        )
        nodes = [
            {
                "id": checkpoint.get("id"),
                "parent_id": checkpoint.get("parent_id"),
                "content_preview": checkpoint.get("preview", ""),
                "content": checkpoint.get("content", checkpoint.get("preview", "")),
                "timestamp": checkpoint.get("timestamp"),
            }
            for checkpoint in checkpoints
        ]
        leaf_id_getter = getattr(store, "checkpoint_branch_tip", None)
        leaf_id = (
            leaf_id_getter(granularity=granularity, branch_tip=branch_tip)
            if callable(leaf_id_getter)
            else store.active_branch
        )
        return {"nodes": nodes, "leaf_id": leaf_id}

    def list_history(self, session_id: str) -> dict[str, Any]:
        store = self._session_manager.history_store(session_id)
        return store.list_history()

    async def rewind(
        self,
        session_id: str,
        checkpoint_id: str,
        *,
        mode: str = "conversation",
        linear: bool = False,
    ) -> dict[str, Any]:
        return await self.checkout(
            session_id, checkpoint_id, "before", mode=mode, linear=linear
        )

    async def checkout(
        self,
        session_id: str,
        checkpoint_id: str,
        position: str,
        *,
        mode: str = "conversation",
        linear: bool = False,
    ) -> dict[str, Any]:
        """Rewind conversation and/or skill files to a checkpoint.

        ``mode``: ``conversation`` (default) only moves the branch — today's
        behavior, so existing callers that omit ``mode`` are unchanged; ``both``
        restores conversation + skill files; ``code`` restores only files
        without touching the conversation branch. File restore is a no-op
        unless the file-checkpoint feature is active for this session.

        ``linear=True`` (skill editor) permanently drops everything after the
        target instead of branching, keeping a single fork-free timeline. Has no
        effect for ``code`` mode (which does not move the conversation).
        """
        # Every conversation/both checkout moves history; code-only mutates files
        # when checkpoints are active. Serialize all such operations so a branch
        # move cannot race a threaded truncate/restore from another request.
        mutates = mode in ("conversation", "both") or (
            mode == "code" and self._file_checkpoints_active(session_id)
        )
        if mutates:
            with self._file_checkpoint_operation(session_id):
                return await run_async_cancellation_safe(
                    Engine._checkout_reserved(
                        self,
                        session_id,
                        checkpoint_id,
                        position,
                        mode=mode,
                        linear=linear,
                    )
                )
        store = await run_sync_cancellation_safe(
            self._session_manager.history_store, session_id
        )
        return await Engine._checkout_after_checkpoint_guard(
            self,
            session_id,
            checkpoint_id,
            position,
            mode=mode,
            linear=linear,
            store=store,
        )

    async def _checkout_reserved(
        self,
        session_id: str,
        checkpoint_id: str,
        position: str,
        *,
        mode: str,
        linear: bool,
    ) -> dict[str, Any]:
        # Settle pending compaction (exit auto + manual) before any restore or
        # branch move, so a late compactor cannot diverge from restored files.
        await self._chat_orchestrator.cancel_pending_compaction(session_id)
        store = await run_sync_cancellation_safe(
            self._session_manager.history_store, session_id
        )
        return await Engine._checkout_after_checkpoint_guard(
            self,
            session_id,
            checkpoint_id,
            position,
            mode=mode,
            linear=linear,
            store=store,
        )

    async def _checkout_after_checkpoint_guard(
        self,
        session_id: str,
        checkpoint_id: str,
        position: str,
        *,
        mode: str,
        linear: bool,
        store: Any,
    ) -> dict[str, Any]:
        if mode == "code":
            # Files-only: do NOT move the branch or write a rewind_marker.
            target = store.resolve_checkout_target(checkpoint_id, position)
            restored = await self._restore_skill_files(session_id, target)
            if restored:
                # The current tip's files just changed without the conversation
                # moving — re-record them so continuing from here rewinds right.
                await self._resnapshot_current_tip(session_id, store.active_branch)
            return {
                "id": checkpoint_id,
                "position": position,
                "branch_tip": store.active_branch,
                "mode": "code",
                "files_restored": restored,
            }
        # Resolve the target up front so "both" can restore files before any
        # branch move and "linear" can truncate to the same point.
        target = store.resolve_checkout_target(checkpoint_id, position)
        restored = False
        if mode == "both":
            restored = await self._restore_skill_files(session_id, target)
        if linear:
            # Pending compaction was already settled above (mutates guard).
            def _truncate_isolated_history() -> list[str]:
                isolated = type(store)(
                    store.session_dir,
                    history_dir=store.history_dir,
                )
                return isolated.truncate_to(target)

            removed = await run_sync_cancellation_safe(_truncate_isolated_history)
            self._session_manager.invalidate_history_cache(session_id)
            if removed and self._file_checkpoints_active(session_id):
                await run_sync_cancellation_safe(
                    self._file_snapshot_store(session_id).prune_keys, removed
                )
            if not restored:
                # Conversation-only linear rewind left skill_data/ at the current
                # files while target's manifest still describes old files. Re-record
                # so a later "both" rewind restores what the user kept. ("both"
                # already restored files to match target, so skip there.)
                await self._resnapshot_current_tip(session_id, target)
            result: dict[str, Any] = {
                "id": checkpoint_id,
                "position": position,
                "branch_tip": target,
            }
        else:
            result = store.checkout(checkpoint_id, position)
        self._clear_fork_pause_states(session_id)
        reset_environment_context = getattr(self, "reset_environment_context", None)
        if callable(reset_environment_context):
            reset_environment_context(session_id)
        result["mode"] = mode
        result["files_restored"] = restored
        result["linear"] = linear
        return result

    async def switch_branch(
        self, session_id: str, checkpoint_id: str
    ) -> dict[str, Any]:
        # Branch switching always moves history and may also restore files.
        with self._file_checkpoint_operation(session_id):
            return await run_async_cancellation_safe(
                Engine._switch_branch_reserved(self, session_id, checkpoint_id)
            )

    async def _switch_branch_reserved(
        self,
        session_id: str,
        checkpoint_id: str,
    ) -> dict[str, Any]:
        await self._chat_orchestrator.cancel_pending_compaction(session_id)

        def _load_validated_store() -> Any:
            store = self._session_manager.history_store(session_id)
            if checkpoint_id not in set(store.branches):
                raise ValueError(f"Branch tip '{checkpoint_id}' not found")
            return store

        store = await run_sync_cancellation_safe(_load_validated_store)
        return await Engine._switch_branch_after_checkpoint_guard(
            self, session_id, checkpoint_id, store
        )

    async def _switch_branch_after_checkpoint_guard(
        self,
        session_id: str,
        checkpoint_id: str,
        store: Any,
    ) -> dict[str, Any]:
        # Restore files BEFORE moving the branch so a restore failure (e.g. a
        # corrupt/missing blob) leaves conversation and files in sync — the
        # branch isn't moved, so the request fails cleanly with no desync.
        await self._restore_skill_files(session_id, checkpoint_id)
        store.checkout(checkpoint_id, "turn_end")
        self._clear_fork_pause_states(session_id)
        reset_environment_context = getattr(self, "reset_environment_context", None)
        if callable(reset_environment_context):
            reset_environment_context(session_id)
        return {"id": checkpoint_id, "leaf_id": checkpoint_id}

    def list_resumable_sessions(self) -> list[SessionInfo]:
        return self._session_manager.index.list_resumable()

    def take_pending_session_title(self, session_id: str) -> dict[str, Any] | None:
        return self._pending_session_titles.pop(session_id, None)

    async def generate_early_session_title(
        self,
        session_id: str,
        message: Any,
        *,
        trace_context: dict[str, str] | None = None,
        source: str = "ui",
    ) -> str | None:
        """消息一发出就异步生成标题，不等这一轮任务跑完（见 #1747 后续反馈）。

        整轮结束后的 finalize_pending_session_title 仍会照常判断 needs_title，
        但那时 session.intent 已经非空，天然不会再重复生成。
        """
        session = self.get_session(session_id)
        if session is None or (session.intent or "").strip():
            return None
        user_text = extract_message_text(message)
        if not user_text:
            return None
        if session_id in self._pending_early_titles:
            # 已经有一个早期标题生成任务在飞——不要再发一次请求跟它竞态，
            # 谁的 LLM 响应先回来谁就赢，可能永久用后一条追问命名会话。
            return None
        # 占位必须在第一个 await 之前——检查和占位之间只要隔了一次 await，
        # 两个几乎同时进来的任务就都能在对方占位前通过检查，这道锁形同虚设。
        # 存 Event 而不是纯占位标记，是为了让 finalize_pending_session_title
        # 能在这次调用还在飞的时候等它跑完，而不是直接放弃兜底（见下方）。
        pending_event = asyncio.Event()
        self._pending_early_titles[session_id] = pending_event
        try:
            history_store = await asyncio.to_thread(
                self._session_manager.history_store, session_id
            )
            if _title_generation_locked(history_store.all_entries()):
                return None
            llm_config = LLMRequestConfig(
                model=(await asyncio.to_thread(self._session_manager.get_session_config, session_id)).model
            )
            if trace_context is None:
                # 这个时间点还没有真正的 chat_run_id（整轮任务尚未开始），
                # 但仍需要 session_id 才能让 PayloadLoggingLLMClient 抓到
                # 这次请求，否则完全不出现在会话的调试日志里。source 要用
                # 调用方传入的真实来源（sdk/ui），不能都算成 ui——否则每个
                # headless SDK 请求的早期标题调用都会在按来源过滤的日志和
                # 评估里被错误分类。
                trace_context = {
                    TRACE_SESSION_ID_HEADER: session_id,
                    TRACE_CHAT_RUN_ID_HEADER: f"early-title-{uuid.uuid4().hex[:12]}",
                    TRACE_SOURCE_HEADER: source,
                }
            title = await generate_session_title_from_message(
                self._get_session_llm(session_id, llm_config.model),
                user_text,
                llm_config=llm_config,
                trace_context=trace_context,
            )
        finally:
            self._pending_early_titles.pop(session_id, None)
            pending_event.set()
        if not title:
            return None
        if self.get_session(session_id) is None:
            return None
        if not self._session_manager.index.set_intent_if_empty(session_id, title):
            return None
        history_store.append_annotation(
            {
                "kind": "post_chat_followup",
                "loop_name": "root",
                "data": {"auto_title_generated": True},
            }
        )
        return title

    async def generate_market_review_summary(
        self,
        session_id: str,
        reviews: list[str],
    ) -> str | None:
        """给 ``PublishService`` 用:应用发了真正的新版本时,用这个会话自己的
        LLM 把当前评价列表总结成一段话,回写 blade-os 的 ``ai_review_summary``。
        跟 ``generate_early_session_title`` 同一个模式(``_get_session_llm``
        拿绑定当前会话用户 PAT 的 client),但不需要那边"会话必须还存在 /
        intent 判重"那套早期标题专用的状态机——这是一次性的后台总结任务,
        不影响会话本身,失败静默返回 None(锦上添花,不阻断部署)。
        """
        if self.get_session(session_id) is None:
            return None
        llm_config = LLMRequestConfig(
            model=(await asyncio.to_thread(self._session_manager.get_session_config, session_id)).model
        )
        return await generate_review_summary_text(
            self._get_session_llm(session_id, llm_config.model),
            reviews,
            llm_config=llm_config,
        )

    async def finalize_pending_session_title(
        self,
        session_id: str,
        pending: dict[str, Any] | None,
    ) -> str | None:
        if not pending:
            return None

        session = self.get_session(session_id)
        if session is None:
            return None
        llm_config = pending.get("llm_config")
        if not isinstance(llm_config, LLMRequestConfig):
            llm_config = LLMRequestConfig(
                model=(await asyncio.to_thread(self._session_manager.get_session_config, session_id)).model
            )
        conversation = list(pending.get("conversation") or [])
        plan_statuses = pending.get("plan_statuses")
        if isinstance(plan_statuses, list) and plan_statuses:
            status_counts = {
                status: sum(1 for value in plan_statuses if value == status)
                for status in ("pending", "running", "done", "failed")
            }
            conversation.append(
                {
                    "role": "user",
                    "content": (
                        "<plan-status>当前计划步骤状态仅用于结果资格判断："
                        + ", ".join(
                            f"{status}={count}"
                            for status, count in status_counts.items()
                            if count
                        )
                        + "</plan-status>"
                    ),
                }
            )
        # needs_title 是整轮任务开始时算好存下来的快照；如果这轮任务跑得比
        # 早期标题生成还快，此时 _pending_early_titles 里那次调用可能仍未
        # 落地。之前的做法是看到还在飞就直接跳过——但早期标题一旦随后失败
        # /超时/返回空，兜底已经被跳过、也没人重试，会话会永久没有标题
        # （见 PR #1773 review 意见）。改成等它跑完（有超时兜底，避免早期
        # 标题异常挂起时拖死这里）再看 session.intent 是否真的已经写入：
        # 写入了就不用再生成，没写入（包括失败、超时）就照常兜底生成，
        # 正确性优先于"少一次可能重复的 LLM 调用"。
        pending_early_title = self._pending_early_titles.get(session_id)
        if pending_early_title is not None:
            try:
                await asyncio.wait_for(
                    pending_early_title.wait(),
                    timeout=_EARLY_TITLE_JOIN_TIMEOUT_SECONDS,
                )
            except TimeoutError:
                pass
            session = self.get_session(session_id)
            if session is None:
                return None
        needs_title = (
            bool(pending.get("needs_title")) and not (session.intent or "").strip()
        )
        needs_project_title = False
        try:
            from blade_agent.server.deps import get_agent_board_store_optional

            board_store = get_agent_board_store_optional()
            needs_project_title = (
                session.solution_id == "app-dev"
                and board_store is not None
                and bool(
                    (project := board_store.get_by_session(session_id)) is not None
                    and not project.name
                )
            )
        except Exception:
            needs_project_title = False
        followup_kwargs: dict[str, Any] = {
            "needs_title": needs_title,
            "llm_config": llm_config,
            "trace_context": pending.get("trace_context"),
        }
        if needs_project_title:
            followup_kwargs["needs_project_title"] = True
        result = await generate_conversation_followup(
            self._get_session_llm(session_id, llm_config.model),
            conversation,
            **followup_kwargs,
        )
        if self.get_session(session_id) is None:
            return None
        generated_title = result.get("title")
        generated_project_title = result.get("project_title")
        title_updated: str | None = None
        history_store = await asyncio.to_thread(self._session_manager.history_store, session_id)
        if (
            needs_title
            and isinstance(generated_title, str)
            and generated_title
            and not _title_generation_locked(history_store.all_entries())
            and self._session_manager.index.set_intent_if_empty(
                session_id, generated_title
            )
        ):
            title_updated = generated_title
        if isinstance(generated_project_title, str) and generated_project_title:
            try:
                board_store = get_agent_board_store_optional()
                project = (
                    board_store.get_by_session(session_id) if board_store else None
                )
                if project is not None:
                    renamed = board_store.update_name_if_matches(
                        project.id,
                        project.user_id,
                        expected_name="",
                        name=generated_project_title,
                    )
                    if renamed is not None:
                        result["project_id"] = project.id
                        result["project_name"] = renamed.name
            except Exception:
                logger.exception(
                    "project title update failed for session %s", session_id
                )

        raw_suggestions = result.get("suggestions")
        suggestions = list(raw_suggestions) if isinstance(raw_suggestions, list) else []
        recaption = str(result.get("recaption") or "")
        raw_artifacts = result.get("final_artifacts")
        final_artifacts = list(raw_artifacts) if isinstance(raw_artifacts, list) else []
        feedback_eligible = result.get("feedback_eligible") is True
        # The recaption stands on its own — don't drop it just because the
        # suggestions came back empty.
        valid_followup = bool(
            suggestions or recaption or final_artifacts or feedback_eligible
        )
        entries = history_store.entries()
        latest_user_id, latest_assistant_id = _latest_root_exchange_ids(entries)
        user_entry_id = str(pending.get("user_entry_id") or "")
        assistant_entry_id = str(pending.get("assistant_entry_id") or "")
        followup_is_current = (
            valid_followup
            and latest_user_id == user_entry_id
            and latest_assistant_id == assistant_entry_id
        )
        if valid_followup and not followup_is_current:
            logger.debug(
                "dropping stale post-chat follow-up (session_id=%s, assistant_entry_id=%s)",
                session_id,
                assistant_entry_id,
            )
        event_data: dict[str, Any] = {}
        if followup_is_current:
            event_data.update(
                assistant_entry_id=assistant_entry_id,
                recaption=recaption,
                suggestions=suggestions,
                feedback_eligible=feedback_eligible,
                feedback_scope="latest_result",
            )
            if final_artifacts:
                event_data["final_artifacts"] = final_artifacts
        if title_updated:
            event_data["auto_title_generated"] = True
        if result.get("project_id") is not None:
            event_data["project_id"] = result["project_id"]
            event_data["project_name"] = result.get("project_name", "")
        if not event_data:
            return title_updated

        history_store.append_annotation(
            {
                "kind": "post_chat_followup",
                "loop_name": "root",
                "data": {
                    **event_data,
                    "console_cwd": str(pending.get("console_cwd") or ""),
                    "node_id": get_host_id(),
                },
            }
        )
        if followup_is_current:
            self._session_manager.index.set_result_feedback_eligibility(
                session_id,
                assistant_entry_id if feedback_eligible else None,
            )
            emit(
                pending.get("event_handler")
                or self._event_handler_for_session(session_id),
                "session:post_chat_followup",
                session_id,
                **event_data,
            )
        return title_updated
