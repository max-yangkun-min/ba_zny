"""Host service assembly entrypoint."""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Awaitable, Callable, Sequence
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
from ._engine_compaction import build_compactor_factory, cleanup_orphan_archive_tmp_dirs
from ._engine_helpers import (
    EngineHelperMixin,
    build_sandbox_config,
    maybe_generate_session_title,
    prepare_sandbox_skill_mount,
)
from .network_env import NetworkEnvMonitor
from ._engine_memory import EngineMemoryMixin
from ._engine_replay import EngineReplayMixin
from ._engine_runtime import EngineRuntimeMixin
from ._engine_session_create import EngineSessionCreateMixin
from ._engine_token_count import EngineTokenCountMixin
from ._engine_skills import EngineSkillMixin

from .execution import SessionExecutionRuntime
from .fork_pause import ChildPauseState
from .fork_resume import ForkResumeMixin
from .llm import EngineConfig, OpenAICompatLLMClient, PayloadLoggingLLMClient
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
from .sandbox import DockerSandboxProvider
from .sandbox.docker import (
    ResetResult,
    UpgradeResult,
    read_persistent_container_version,
    resolve_newest_local_sandbox_image,
    reset_user_computer as reset_docker_user_computer,
    upgrade_user_computer as upgrade_docker_user_computer,
)
from .sessions import ModeId, PayloadLogStore, SessionInfo, SessionManager, SessionStatus
from .solutions import SolutionRegistry
from .skills import SkillRegistry
from .skills.use_service import SkillUseService
from .tool_host import (
    ToolRegistry,
)
from .tracing import create_tracing_provider

logger = logging.getLogger(__name__)
_SANDBOX_SEMVER_TAG = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)$")


def _parse_sandbox_version_tag(tag: str | None) -> tuple[int, int, int] | None:
    if tag is None:
        return None
    match = _SANDBOX_SEMVER_TAG.match(tag)
    if match is None:
        return None
    return tuple(int(part) for part in match.groups())


def _sandbox_version_to_string(version: tuple[int, int, int]) -> str:
    return f"v{version[0]}.{version[1]}.{version[2]}"


class Engine(
    ForkResumeMixin,
    EngineSkillMixin,
    EngineTokenCountMixin,
    EngineMemoryMixin,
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

        profile = config.create_profile()
        self._profile = profile
        self._session_manager = session_manager or SessionManager(self._workspace, default_model=profile.model)
        cleanup_orphan_archive_tmp_dirs(self._session_manager.workspace)
        self._payload_log_store = PayloadLogStore.for_workspace(self._workspace)
        self._llm = llm_client or OpenAICompatLLMClient(profile)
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
        self._solution_registry = SolutionRegistry.scan_builtin(skill_registry=self._skill_registry)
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
            self._memory_store = MemoryStore(
                self._session_manager.index._conn,
                self._session_manager.index._lock,
            )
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
        self._session_access_host_resolver: Callable[[str], Any | None] | None = None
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
                session_only_resolver=self._is_solution_session,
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
            memory_store=self._memory_store,
            memory_service=self._memory_service,
            tool_approval=tool_approval,
            default_enable_thinking=profile.enable_thinking,
            default_max_turns=config.max_turns,
            context_window=profile.context_window,
            event_handler=event_handler,
            plan_progress_profile=config.fast_profile(),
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
            ),
            compaction_enabled=config.compaction_ratio > 0,
            env_resolver=self._resolve_tool_env,
            sandbox_agents_md_resolver=getattr(
                self._execution_runtime, "sandbox_agents_md_for_session", None
            ),
            sandbox_skills_resolver=getattr(
                self._execution_runtime, "sandbox_skills_for_session", None
            ),
            session_access_host_resolver=self._resolve_session_access_host,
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

    def reload_solution_registry(self) -> SolutionRegistry:
        self._solution_registry = SolutionRegistry.scan_builtin(skill_registry=self._skill_registry)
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

    def _is_solution_session(self, session_id: str) -> bool:
        info = self._session_manager.index.get(session_id)
        return bool(info and info.solution_id)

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
        self._plan_trackers.pop(session_id, None)
        self._pending_session_titles.pop(session_id, None)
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

    async def rewind(self, session_id: str, checkpoint_id: str) -> dict[str, Any]:
        return await self.checkout(session_id, checkpoint_id, "before")

    async def checkout(
        self,
        session_id: str,
        checkpoint_id: str,
        position: str,
    ) -> dict[str, Any]:
        store = self._session_manager.history_store(session_id)
        result = store.checkout(checkpoint_id, position)
        self._clear_fork_pause_states(session_id)
        return result

    async def switch_branch(self, session_id: str, checkpoint_id: str) -> dict[str, Any]:
        store = self._session_manager.history_store(session_id)
        if checkpoint_id not in set(store.branches):
            raise ValueError(f"Branch tip '{checkpoint_id}' not found")
        store.checkout(checkpoint_id, "turn_end")
        self._clear_fork_pause_states(session_id)
        return {"id": checkpoint_id, "leaf_id": checkpoint_id}

    def list_resumable_sessions(self) -> list[SessionInfo]:
        return self._session_manager.index.list_resumable()

    async def reap_sandbox_orphans(
        self,
        *,
        on_reap: Callable[[str], int | None | Awaitable[int | None]] | None = None,
    ) -> None:
        cfg = build_sandbox_config(self._config, network_env=self._network_monitor.current)
        try:
            await DockerSandboxProvider.reap_orphans(
                timeout_sec=cfg.session_cleanup_timeout_sec,
                grace_period_sec=cfg.orphan_grace_period_sec,
                on_reap=on_reap,
            )
        except Exception:
            logger.warning("orphan reap 失败 (non-fatal)", exc_info=True)

    async def reset_user_computer(self, user_id: str) -> ResetResult:
        for session in self._session_manager.index.list_active_persistent(user_id):
            self.stop(session.id)
            await self._execution_runtime.drop_session_async(session.id)
            self._session_manager.index.update_status(session.id, SessionStatus.INTERRUPTED)
        import docker

        client = docker.from_env()
        try:
            result = await reset_docker_user_computer(user_id, client)
        finally:
            await asyncio.to_thread(client.close)
        if result.success:
            # Workspace 文件是 host bind mount，不在 named volume 里，必须单独清。
            # 否则下次持久 session 启动时，旧文件会重新 mount 进容器。
            try:
                self._session_manager.purge_persistent_user_workspace(user_id)
            except OSError as exc:
                return ResetResult(
                    success=False,
                    removed_containers=result.removed_containers,
                    removed_volume=result.removed_volume,
                    cleared_memo=result.cleared_memo,
                    error_msg=f"Failed to remove persistent workspace dir for {user_id}: {exc}",
                )
        return result

    async def upgrade_user_computer(self, user_id: str) -> UpgradeResult:
        import docker
        import docker.errors

        cfg = build_sandbox_config(self._config, network_env=self._network_monitor.current)
        client = docker.from_env()
        try:
            target = resolve_newest_local_sandbox_image(client, cfg.image)
            if target is None:
                return UpgradeResult(success=False, error_msg="无可升级的版本")
            target_version = _sandbox_version_to_string(target[1])
            try:
                current_semver = _parse_sandbox_version_tag(read_persistent_container_version(user_id, client))
            except docker.errors.NotFound:
                current_semver = None
            if current_semver is not None and current_semver >= target[1]:
                return UpgradeResult(success=False, error_msg="已是最新版本")
            for session in self._session_manager.index.list_active_persistent(user_id):
                self.stop(session.id)
                await self._execution_runtime.drop_session_async(session.id)
                self._session_manager.index.update_status(session.id, SessionStatus.INTERRUPTED)
            return await upgrade_docker_user_computer(user_id, client, target_version)
        finally:
            await asyncio.to_thread(client.close)

    async def get_computer_upgrade_status(self, user_id: str) -> dict[str, Any]:
        cfg = build_sandbox_config(self._config, network_env=self._network_monitor.current)
        import docker
        import docker.errors

        client = docker.from_env()
        try:
            try:
                current_version = read_persistent_container_version(user_id, client)
            except docker.errors.NotFound:
                return {
                    "upgrade_available": False,
                    "reason": "no_container",
                    "current_version": None,
                    "target_version": None,
                }
            target = resolve_newest_local_sandbox_image(client, cfg.image)
            if target is None:
                return {
                    "upgrade_available": False,
                    "reason": "no_target",
                    "current_version": current_version,
                    "target_version": None,
                }
            target_version = _sandbox_version_to_string(target[1])
            if current_version == "latest":
                return {
                    "upgrade_available": True,
                    "reason": "current_latest",
                    "current_version": current_version,
                    "target_version": target_version,
                }
            current_semver = _parse_sandbox_version_tag(current_version)
            if current_semver is not None and current_semver >= target[1]:
                return {
                    "upgrade_available": False,
                    "reason": "up_to_date",
                    "current_version": current_version,
                    "target_version": target_version,
                }
            return {
                "upgrade_available": True,
                "reason": "upgrade_available",
                "current_version": current_version,
                "target_version": target_version,
            }
        finally:
            await asyncio.to_thread(client.close)

    async def list_sandbox_session_ids(self) -> set[str]:
        return await DockerSandboxProvider.list_alive_session_ids()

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
            self._llm,
            self._profile,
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
