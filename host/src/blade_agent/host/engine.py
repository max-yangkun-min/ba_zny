"""Host service assembly entrypoint."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.protocols.execution import (
    EnvResolver,
    ExecutionRuntime,
)
from blade_agent.core.protocols.history import CheckpointGranularity
from blade_agent.core.protocols.llm import LLMClient as LLMClientProtocol
from blade_agent.core.protocols.tool_host import ToolApproval
from blade_agent.core.tracing import TracingLLMClient

from ._chat_service import ChatService as _ChatService
from ._engine_background import EngineBackgroundMixin
from ._engine_computer import EngineComputerMixin
from ._engine_compaction import build_compactor_factory, cleanup_orphan_archive_tmp_dirs
from ._engine_helpers import (
    EngineHelperMixin,
    maybe_generate_session_title,
    prepare_sandbox_skill_mount,
)
from .network_env import NetworkEnvMonitor
from ._engine_memory import EngineMemoryMixin
from ._engine_model_config import EngineModelConfigMixin
from ._engine_replay import EngineReplayMixin
from ._engine_runtime import EngineRuntimeMixin
from ._engine_session_create import EngineSessionCreateMixin
from ._engine_token_count import EngineTokenCountMixin
from ._engine_skills import EngineSkillMixin

from .execution import SessionExecutionRuntime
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
    extract_plan_yaml_from_history_entries,
    load_tasks_from_plan_yaml,
)
from .projections import ProjectionBuilder

from .session_asset_store import SessionAssetStore
from .sessions import ModeId, PayloadLogStore, SessionInfo, SessionManager
from .solutions import Solution, SolutionNotFound, SolutionRegistry
from .skills import SkillRegistry
from .skills.use_service import SkillUseService
from .tool_host import (
    ToolRegistry,
)
from .tracing import create_tracing_provider

logger = logging.getLogger(__name__)


class Engine(
    EngineComputerMixin,
    ForkResumeMixin,
    EngineSkillMixin,
    EngineTokenCountMixin,
    EngineMemoryMixin,
    EngineModelConfigMixin,
    EngineReplayMixin,
    EngineSessionCreateMixin,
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
    ) -> None:
        if isinstance(skill_source_paths, (str, Path)):
            skill_source_paths = [skill_source_paths]
        self._skill_source_paths = tuple(Path(path).resolve() for path in skill_source_paths)
        self._download_cache_path = Path(download_cache_path).resolve() if download_cache_path is not None else None
        self._workspace = Path(workspace_path).resolve()
        self._config = config
        self._event_handler = event_handler
        self._workspace.mkdir(parents=True, exist_ok=True)
        self._session_asset_store = SessionAssetStore(
            self._workspace / "session-assets" / "solutions"
        )

        profile = self._initialize_model_config(config)
        self._session_manager = session_manager or SessionManager(self._workspace, default_model=profile.model)
        cleanup_orphan_archive_tmp_dirs(self._session_manager.workspace)
        self._payload_log_store = PayloadLogStore.for_workspace(self._workspace)
        self._llm = llm_client or self._build_runtime_llm()
        self._llm = PayloadLoggingLLMClient(self._llm, self._payload_log_store)
        tracing_provider = create_tracing_provider()
        if tracing_provider is not None:
            self._llm = TracingLLMClient(self._llm, tracing_provider)
        self._tracing_provider = tracing_provider
        self._skill_registry = skill_registry or SkillRegistry(
            source_paths=self._skill_source_paths,
            download_cache_path=self._download_cache_path,
        )
        self._solution_registry_generation = 0
        # 用户态/发布的 solution 落到系统用户的个人电脑目录,与 builtin 一同被注册。
        self._user_solutions_root = self._workspace / "users" / "system" / "智能体解决方案"
        # session-scoped solutions:create_session(... session_solution=...) 写入,
        # 避免 reload_solution_registry() 丢掉草稿,也不让一个用户的草稿进
        # 全局 registry 影响其他用户。key 是 session_id(就是新建出来的那个)。
        self._session_local_solutions: dict[str, Solution] = {}
        self._solution_registry = SolutionRegistry.scan_builtin(
            skill_registry=self._skill_registry,
            extra_roots=(self._user_solutions_root,),
        )
        # 启动期一次性把已有 user session 的 solution_name/ 扫进 registry,让
        # user-solution 跟 builtin-solution 一样「冷启动后就在 registry 里」,
        # 不依赖任何运行时回退。
        try:
            all_sessions = self._session_manager.index.list_all()
            loaded = self._solution_registry.scan_user_sessions(
                all_sessions,
                workspace_resolver=self._session_manager.sandbox_workspace_for_session,
                skill_registry=self._skill_registry,
            )
            if loaded:
                logger.info(
                    "loaded %d user-solution(s) from existing sessions", loaded
                )
        except Exception:
            logger.exception("scan_user_sessions failed; continuing with builtin only")
        self._sandbox_skills_root = prepare_sandbox_skill_mount(
            self._workspace,
            self._skill_source_paths,
            self._skill_registry,
        )
        self._execution_runtime: ExecutionRuntime = execution_runtime or SessionExecutionRuntime(
            self._workspace,
            session_dir_resolver=self._session_manager.sandbox_workspace_for_session,
            sandbox_provider_factory=lambda root, session_id: self._create_sandbox_provider(
                root=root,
                session_id=session_id,
            ),
            sandbox_max_pipe_capture_bytes=config.sandbox_max_pipe_capture_bytes,
        )
        self._plan_trackers: dict[str, Any] = {}
        self._active_registry_tokens: dict[str, str] = {}
        self._fork_pause_registry: dict[str, ChildPauseState] = {}
        self._tool_registry = tool_registry or ToolRegistry()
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
        self._env_resolver: EnvResolver | None = None
        self._session_api_key_resolver: Callable[[str], str | None] | None = None
        self._session_access_host_resolver: Callable[[str], Any | None] | None = None
        self._session_create_callback: Callable[[str, str | None], None] | None = None
        if tool_registry is None:
            self._register_builtin_providers(self._execution_runtime)
        self._skill_use_service: SkillUseService | None = None
        if isinstance(self._execution_runtime, ExecutionRuntime):
            self._skill_use_service = SkillUseService(
                self._skill_registry,
                self._execution_runtime,
                runtime_resolver=getattr(self._execution_runtime, "runtime_for_session", None),
                session_workspace_resolver=self._session_manager.sandbox_workspace_for_session,
                session_skill_root_resolver=self._session_manager.sandbox_skill_root,
                memory_store=self._memory_store,
                user_id_resolver=self._resolve_session_user_id,
                memory_enabled_resolver=self._is_session_memory_enabled,
                registry_token_resolver=self._resolve_session_registry_token,
                registry_allowed_resolver=self._is_registry_allowed,
                on_first_skill_use=self._maybe_bind_first_skill,
                env_resolver=self._resolve_tool_env,
                event_handler_resolver=self._event_handler_for_session,
            )
        self._pending_user_message_drainer: Callable[[str], Callable[[], list[str]]] | None = None
        self._pending_session_titles: dict[str, dict[str, Any]] = {}
        self._last_auto_titles: dict[str, str] = {}
        self._pending_memory_extractions: dict[str, dict[str, Any]] = {}
        self._memory_review_tasks: dict[str, asyncio.Task[None]] = {}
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
            session_solution_resolver=lambda sid: self._session_local_solutions.get(sid),
            memory_store=self._memory_store,
            memory_service=self._memory_service,
            tool_approval=tool_approval,
            default_enable_thinking=profile.enable_thinking,
            default_max_turns=config.max_turns,
            context_window=profile.context_window,
            event_handler=event_handler,
            plan_progress_profile=config.fast_profile(),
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
            sandbox_skills_resolver=getattr(
                self._execution_runtime, "sandbox_skills_for_session", None
            ),
            session_access_host_resolver=self._resolve_session_access_host,
            auto_skill_downloader=lambda sid, token: self.auto_download_installed_skills_for_session(
                sid,
                registry_token=token,
            ),
        )
        self.chat = _ChatService(self)
        self._projection_builder_factory = lambda session_id: ProjectionBuilder(
            self.display_name_for_tool,
            sequence_provider=lambda: self._session_manager.next_sequence(session_id),
        )

    def _build_pending_user_message_drainer(self) -> Callable[[str], Callable[[], list[str]]]:
        return lambda sid: self._pending_user_message_drainer(sid) if self._pending_user_message_drainer else lambda: []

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
    def chat_orchestrator(self) -> ChatOrchestrator:
        return self._chat_orchestrator

    @property
    def skill_registry(self) -> SkillRegistry:
        return self._skill_registry

    @property
    def solution_registry(self) -> SolutionRegistry:
        return self._solution_registry

    @property
    def user_solutions_root(self) -> Path:
        return self._user_solutions_root

    def ensure_solution_from_registry(self, registry_id: str) -> str:
        """按 ``org/name`` 从 skill_registry 下载并热加载注册;返回本地 solution id。

        - 优先下载(已注册同 id 也重新拉取覆盖,取最新)。
        - 下载不到时(未托管 / registry 不可达)若本地已有同名 solution(builtin 或
          先前已注册)则回退用本地那个 —— 保证原有 builtin 方案经 ``?id=org/name``
          仍能打开,不被新机制破坏。

        供 /open-solution?id=<org>/<name>。
        """
        from .solutions.remote_sync import (
            RemoteSolutionError,
            download_and_unpack,
            resolve_registry_coord,
        )

        raw = (registry_id or "").strip().strip("/")
        name = raw.rsplit("/", 1)[-1]  # 'blade/smart_bid'→'smart_bid';'smart_bid'→'smart_bid'
        try:
            # 只给 name 时到 registry 反查出 org/name,再下载(兼容旧式纯路径链接)。
            coord = resolve_registry_coord(raw)
            local_id = download_and_unpack(
                coord, user_solutions_root=self._user_solutions_root
            )
        except RemoteSolutionError:
            # 回退:本地已有同名(builtin/已注册)→ 直接用,不强依赖下载/registry。
            if name in self._solution_registry:
                return name
            raise
        self.reload_solution_registry()
        if local_id not in self._solution_registry:
            reason = self._solution_registry.list_invalid().get(local_id, "未知原因")
            raise RemoteSolutionError(f"注册失败: {local_id} — {reason}")
        return local_id

    def reload_solution_registry(self) -> SolutionRegistry:
        self._solution_registry = SolutionRegistry.scan_builtin(
            skill_registry=self._skill_registry,
            extra_roots=(self._user_solutions_root,),
        )
        self._solution_registry_generation += 1
        chat_orchestrator = getattr(self, "_chat_orchestrator", None)
        if chat_orchestrator is not None:
            chat_orchestrator._solution_registry = self._solution_registry
        return self._solution_registry

    @property
    def skill_use_service(self) -> SkillUseService | None:
        return self._skill_use_service

    @property
    def model(self) -> str:
        return self._config.model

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

    def _sync_template_skills(self, user_workspace: Path, skill_ids: tuple[str, ...]) -> None:
        if not skill_ids:
            return
        skills_dir = user_workspace / ".agents" / "skills"
        skills_dir.mkdir(parents=True, exist_ok=True)
        for skill_id in skill_ids:
            meta = self._skill_registry.resolve_skill(skill_id, skills_dir)
            if meta is None:
                raise ValueError(f"未找到模板预加载技能: {skill_id}")

    def get_session(self, session_id: str) -> SessionInfo | None:
        return self._session_manager.index.get(session_id)

    def update_session_shared(self, session_id: str, shared: bool) -> None:
        self._session_manager.index.update_shared(session_id, shared)

    def update_session_memory_enabled(self, session_id: str, enabled: bool) -> None:
        self._session_manager.index.update_memory_enabled(session_id, enabled)

    def update_session_model(self, session_id: str, model: str) -> None:
        self._session_manager.update_model(session_id, model)

    def set_session_env(self, session_id: str, session_env: dict[str, str]) -> SessionInfo | None:
        return self._session_manager.update_session_env(session_id, session_env)

    def set_bound_skill(self, session_id: str, skill_id: str) -> bool:
        """ship-attack v2：首次绑定 skill 的原子写入入口。实现见
        `_engine_bound_skill.set_bound_skill`（因行数上限拆出）。
        """
        from ._engine_bound_skill import set_bound_skill

        return set_bound_skill(self, session_id, skill_id)

    def _maybe_bind_first_skill(self, session_id: str, skill_id: str) -> str | None:
        """ship-attack v2：供 SkillToolProvider.on_first_skill_use 回调调用的
        best-effort 包装。实现见 `_engine_bound_skill.maybe_bind_first_skill`。
        """
        from ._engine_bound_skill import maybe_bind_first_skill

        return maybe_bind_first_skill(self, session_id, skill_id)

    def _resolve_session_user_id(self, session_id: str) -> str | None:
        info = self._session_manager.index.get(session_id)
        return info.user_id if info is not None else None

    def set_env_resolver(self, resolver: EnvResolver | None) -> None:
        """注入用户环境变量解析器。由 server 层装配（闭包内含 UserDB + runtime_env store）。"""
        self._env_resolver = resolver

    def set_session_access_host_resolver(self, resolver: Callable[[str], Any | None] | None) -> None:
        self._session_access_host_resolver = resolver
        self._chat_orchestrator.set_session_access_host_resolver(
            self._resolve_session_access_host
        )

    def set_session_create_callback(
        self, callback: Callable[[str, str | None], None] | None
    ) -> None:
        self._session_create_callback = callback

    def _resolve_session_access_host(self, session_id: str) -> Any | None:
        if self._session_access_host_resolver is None:
            return None
        try:
            return self._session_access_host_resolver(session_id)
        except Exception:
            logger.warning(
                "session access host resolver failed for session %s",
                session_id,
                exc_info=True,
            )
            return None

    def _resolve_tool_env(self, session_id: str, skill_id: str | None) -> dict[str, str]:
        """稳定的间接层：构造期传给各 ToolProvider，运行期始终读取最新的 _env_resolver。"""
        if self._env_resolver is None:
            return {}
        try:
            return self._env_resolver(session_id, skill_id)
        except Exception:
            logger.warning("env resolver failed for session %s", session_id, exc_info=True)
            return {}

    def _is_session_memory_enabled(self, session_id: str) -> bool:
        info = self._session_manager.index.get(session_id)
        return bool(info is None or info.memory_enabled)

    def get_session_solution(self, session_id: str) -> Solution | None:
        """按 session_id 取该 session 的 solution,优先 session-local 覆盖。

        解析顺序:
        1. ``_session_local_solutions[session_id]`` (create_session 写入的草稿)
        2. ``self._solution_registry.get(...)`` (builtin / extra-root / 启动扫描)

        都不命中返回 None —— 调用方可以再尝试
        ``solution_registry.get_or_load_from_session(workspace=...)`` 从
        session_workspace 的 solution_name/ 兜底加载。
        """
        local = self._session_local_solutions.get(session_id)
        if local is not None:
            return local
        info = self._session_manager.index.get(session_id)
        if info is None or not info.solution_id:
            return None
        try:
            return self._solution_registry.get(info.solution_id)
        except SolutionNotFound:
            # registry miss 归一化成 None:上层调用方(详情页、_is_registry_allowed
            # 等)对"找不到"统一按 None 处理,避免漏写 try/except 就 500。
            return None

    def _is_registry_allowed(self, session_id: str) -> bool:
        info = self._session_manager.index.get(session_id)
        if not info or not info.solution_id:
            return True
        # 用 get_session_solution 兼顾 session-local 草稿:
        # 没找到时按"未注册 solution"放行,避免 cold-start 的草稿 session
        # 因为不在 registry 里就被禁止用 skill。
        solution = self.get_session_solution(session_id)
        if solution is None:
            return True
        return solution.skill_tools_enabled

    def list_sessions(
        self,
        *,
        user_id: str | None = None,
        template_id_prefix: str | None = None,
        limit: int | None = None,
        offset: int = 0,
        solution_id: str | None = None,
    ) -> list[SessionInfo]:
        return self._session_manager.index.list(
            user_id=user_id,
            template_id_prefix=template_id_prefix,
            limit=limit,
            offset=offset,
            solution_id=solution_id,
        )

    def count_sessions(
        self,
        *,
        user_id: str | None = None,
        template_id_prefix: str | None = None,
        solution_id: str | None = None,
    ) -> int:
        return self._session_manager.index.count(
            user_id=user_id,
            template_id_prefix=template_id_prefix,
            solution_id=solution_id,
        )

    def set_session_pinned(
        self,
        session_id: str,
        pinned: bool,
    ) -> SessionInfo | None:
        """置顶/取消置顶。仅更新 SessionIndex；不改 updated_at。"""
        return self._session_manager.index.set_pinned(session_id, pinned)

    def search_sessions(
        self,
        *,
        q: str,
        user_id: str | None = None,
        template_id_prefix: str | None = None,
        limit: int,
        offset: int = 0,
    ):
        from .sessions._session_search import search_sessions as _search

        return _search(
            workspace=self._session_manager.workspace,
            index=self._session_manager.index,
            user_id=user_id,
            template_id_prefix=template_id_prefix,
            q=q,
            limit=limit,
            offset=offset,
        )

    def delete_session(self, session_id: str) -> bool:
        """同步删除 session；已有事件循环时要求调用方改用 ``delete_session_async()``。"""
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return asyncio.run(self.delete_session_async(session_id))
        raise RuntimeError("请在异步上下文中使用 delete_session_async()")

    async def delete_session_async(self, session_id: str) -> bool:
        """异步删除 session，包含完整的 sandbox 容器清理。"""
        self._cleanup_session_state(session_id)
        await self._execution_runtime.drop_session_async(session_id)
        return self._session_manager.delete_session(session_id)

    def _cleanup_session_state(self, session_id: str) -> None:
        """清理 session 关联的内存状态（不涉及 runtime/sandbox）。"""
        self._chat_orchestrator.stop(session_id)
        self._release_chat_transient_state(session_id)
        self._active_registry_tokens.pop(session_id, None)
        self._session_local_solutions.pop(session_id, None)
        self._last_auto_titles.pop(session_id, None)
        self._pending_memory_extractions.pop(session_id, None)
        review_task = self._memory_review_tasks.pop(session_id, None)
        if review_task is not None and not review_task.done():
            review_task.cancel()
        wakeup_task = self._background_wakeup_tasks.pop(session_id, None)
        if wakeup_task is not None and not wakeup_task.done():
            wakeup_task.cancel()
        self._session_event_handlers.pop(session_id, None)
        self._clear_fork_pause_states(session_id)

    def _rollback_session(self, session_id: str) -> None:
        """Best-effort cleanup for create_session rollback in sync or async contexts."""
        self._cleanup_session_state(session_id)
        self._execution_runtime.drop_session(session_id)
        self._session_manager.delete_session(session_id)

    def stop(self, session_id: str) -> bool:
        return self._chat_orchestrator.stop(session_id)

    async def release_session_runtime_after_chat(self, session_id: str) -> None:
        self._release_chat_transient_state(session_id)
        release = getattr(self._execution_runtime, "release_idle_runtime_async", None)
        if not callable(release):
            return
        try:
            await release(session_id)
        except Exception:
            pass

    def _release_chat_transient_state(self, session_id: str) -> None:
        """Release per-session state that is only needed during an active chat."""
        self._chat_orchestrator.cleanup_session(session_id)
        self._pending_session_titles.pop(session_id, None)
        self._plan_trackers.pop(session_id, None)

    async def run_manual_compaction(
        self,
        session_id: str,
        *,
        event_handler: EventHandler | None = None,
    ) -> Any:
        return await self._chat_orchestrator.run_manual_compaction(
            session_id,
            event_handler=event_handler,
        )

    def answer_agent_question(self, session_id: str, agent_id: str, answer: str) -> None:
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
        plan_yaml = extract_plan_yaml_from_history_entries(store.entries(branch_tip=branch_tip))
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
        history = self._session_manager.history_store(session_id)
        current_mode = ModeId(str(self.get_mode(session_id)))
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

        history.append(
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
        history.append(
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
            **{"from": current_mode, "to": ModeId.PLANNING},
        )
        emit(event_handler or self._event_handler, "planning:enter", session_id, loop_name="root")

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
        store = self._session_manager.history_store(session_id)
        # A destructive truncate (linear) or a real skill_data restore (both/code
        # in a checkpoint-active session) must not race the running agent, which
        # still holds the branch tip and keeps appending entries/files.
        mutates = linear or (
            mode in ("both", "code") and self._file_checkpoints_active(session_id)
        )
        if mutates:
            self._reject_rewind_if_chat_running(session_id)
            # Settle pending compaction (exit auto + manual) before any restore
            # or branch move, so a late compactor can't move active_branch and
            # diverge from the restored files — covers code/both/linear alike.
            await self._chat_orchestrator.cancel_pending_compaction(session_id)
        if mode == "code":
            # Files-only: do NOT move the branch or write a rewind_marker.
            target = store.resolve_checkout_target(checkpoint_id, position)
            restored = self._restore_skill_files(session_id, target)
            if restored:
                # The current tip's files just changed without the conversation
                # moving — re-record them so continuing from here rewinds right.
                self._resnapshot_current_tip(session_id, store.active_branch)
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
            restored = self._restore_skill_files(session_id, target)
        if linear:
            # Pending compaction was already settled above (mutates guard).
            removed = store.truncate_to(target)
            if removed and self._file_checkpoints_active(session_id):
                self._file_snapshot_store(session_id).prune_keys(removed)
            if not restored:
                # Conversation-only linear rewind left skill_data/ at the current
                # files while target's manifest still describes old files. Re-record
                # so a later "both" rewind restores what the user kept. ("both"
                # already restored files to match target, so skip there.)
                self._resnapshot_current_tip(session_id, target)
            result: dict[str, Any] = {
                "id": checkpoint_id,
                "position": position,
                "branch_tip": target,
            }
        else:
            result = store.checkout(checkpoint_id, position)
        self._clear_fork_pause_states(session_id)
        result["mode"] = mode
        result["files_restored"] = restored
        result["linear"] = linear
        return result

    async def switch_branch(self, session_id: str, checkpoint_id: str) -> dict[str, Any]:
        store = self._session_manager.history_store(session_id)
        if checkpoint_id not in set(store.branches):
            raise ValueError(f"Branch tip '{checkpoint_id}' not found")
        # This path restores skill_data when checkpoints are active; same
        # running-turn guard as checkout so a direct API/other-tab call can't
        # rewrite files under the running agent, and settle any pending
        # compaction so it can't move active_branch after the switch/restore.
        if self._file_checkpoints_active(session_id):
            self._reject_rewind_if_chat_running(session_id)
            await self._chat_orchestrator.cancel_pending_compaction(session_id)
        # Restore files BEFORE moving the branch so a restore failure (e.g. a
        # corrupt/missing blob) leaves conversation and files in sync — the
        # branch isn't moved, so the request fails cleanly with no desync.
        self._restore_skill_files(session_id, checkpoint_id)
        store.checkout(checkpoint_id, "turn_end")
        self._clear_fork_pause_states(session_id)
        return {"id": checkpoint_id, "leaf_id": checkpoint_id}

    def list_resumable_sessions(self) -> list[SessionInfo]:
        return self._session_manager.index.list_resumable()

    def take_pending_session_title(self, session_id: str) -> dict[str, Any] | None:
        return self._pending_session_titles.pop(session_id, None)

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
        # refresh 时，对比当前 intent 和上次自动生成的标题——不一致说明用户手动改过，跳过
        if pending.get("is_refresh"):
            last_auto = self._last_auto_titles.get(session_id, "")
            if session.intent and session.intent != last_auto:
                return None

        intent_before = session.intent or ""
        generated_title = await maybe_generate_session_title(
            self._get_session_llm(session_id),
            self.resolve_model_profile(self._session_manager.get_session_config(session_id).model),
            pending.get("first_user_input", ""),
            pending.get("first_assistant_output", ""),
            conversation_excerpt=str(pending.get("conversation_excerpt") or ""),
            trace_context=pending.get("trace_context"),
        )
        if generated_title:
            # 生成期间用户可能通过 PATCH 改了标题，重读确认
            fresh = self.get_session(session_id)
            if fresh is not None and (fresh.intent or "") != intent_before:
                return None
            self._session_manager.index.update_intent(session_id, generated_title)
            self._last_auto_titles[session_id] = generated_title
            return generated_title
        return None
