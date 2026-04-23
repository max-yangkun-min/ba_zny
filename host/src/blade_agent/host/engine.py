"""Host service assembly entrypoint."""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.protocols.execution import (
    BackgroundTaskManager,
    CommandRunner,
    ExecutionRuntime,
    FileSystem,
    SkillRunner,
)
from blade_agent.core.protocols.history import CheckpointGranularity
from blade_agent.core.protocols.llm import LLMClient as LLMClientProtocol
from blade_agent.core.protocols.tool_host import ToolApproval
from blade_agent.core.runtime.types import ToolResult
from blade_agent.core.tracing import TracingLLMClient

from ._chat_service import ChatService as _ChatService
from ._engine_compaction import build_compactor_factory, cleanup_orphan_archive_tmp_dirs
from ._engine_helpers import (
    EngineHelperMixin, build_sandbox_config, maybe_generate_session_title,
    prepare_sandbox_skill_mount, short_session_id, spawn_fork_agent, sync_builtin_skills,
    sync_session_skills, write_session_skill_sources_manifest,
)
from ._engine_skills import EngineSkillMixin

from .execution import SessionExecutionRuntime
from .fork_pause import ChildPauseState
from .fork_resume import ForkResumeMixin
from .llm import EngineConfig, OpenAICompatLLMClient
from .memory import MemoryStore, dedupe_memories, extract_memories
from .orchestrator import (
    ChatOrchestrator,
    PromptBuilder,
    extract_plan_yaml_from_history_entries,
    load_tasks_from_plan_yaml,
)
from .projections import ProjectionBuilder
from .sandbox import DockerSandboxProvider, SandboxProvider
from .sessions import ModeId, SessionInfo, SessionManager, TEMPLATES, TemplateId
from .sessions.templates import coerce_template_id
from ._engine_primary_skill import ensure_primary_skill_ready
from .skills import SkillRegistry
from .tool_host import (
    BashToolProvider, BuiltinToolProvider, FileToolProvider, ForkRequest, ForkToolProvider,
    SearchToolProvider, SkillToolProvider, ToolRegistry,
)
from .tracing import create_tracing_provider

logger = logging.getLogger(__name__)


class Engine(ForkResumeMixin, EngineSkillMixin, EngineHelperMixin):
    """Compose host services and expose a small public API."""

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
        chat_orchestrator: ChatOrchestrator | None = None,
    ) -> None:
        if isinstance(skill_source_paths, (str, Path)):
            skill_source_paths = [skill_source_paths]
        self._skill_source_paths = tuple(Path(path).resolve() for path in skill_source_paths)
        self._download_cache_path = (
            Path(download_cache_path).resolve() if download_cache_path is not None else None
        )
        self._workspace = Path(workspace_path).resolve()
        self._config = config
        self._event_handler = event_handler
        self._workspace.mkdir(parents=True, exist_ok=True)

        profile = config.create_profile()
        self._profile = profile
        self._session_manager = session_manager or SessionManager(
            self._workspace, default_model=profile.model
        )
        cleanup_orphan_archive_tmp_dirs(self._session_manager.workspace)
        self._llm = llm_client or OpenAICompatLLMClient(profile)
        tracing_provider = create_tracing_provider()
        if tracing_provider is not None:
            self._llm = TracingLLMClient(self._llm, tracing_provider)
        self._tracing_provider = tracing_provider
        self._skill_registry = skill_registry or SkillRegistry(
            source_paths=self._skill_source_paths,
            download_cache_path=self._download_cache_path,
        )
        self._sandbox_skills_root = prepare_sandbox_skill_mount(
            self._workspace,
            self._skill_source_paths,
            self._skill_registry,
        )
        self._execution_runtime: ExecutionRuntime = execution_runtime or SessionExecutionRuntime(
            self._workspace,
            session_dir_resolver=self._session_manager.user_workspace,
            sandbox_provider_factory=lambda root, session_id: self._create_sandbox_provider(
                root=root,
                session_id=session_id,
            ),
        )
        self._plan_trackers: dict[str, Any] = {}
        self._active_registry_tokens: dict[str, str] = {}
        self._fork_pause_registry: dict[str, ChildPauseState] = {}
        self._tool_registry = tool_registry or ToolRegistry()
        self._memory_store = memory_store
        if self._memory_store is None and config.enable_memory:
            self._memory_store = MemoryStore(
                self._session_manager.index._conn,
                self._session_manager.index._lock,
            )
        if tool_registry is None:
            self._register_builtin_providers(self._execution_runtime)
        self._pending_session_titles: dict[str, dict[str, Any]] = {}
        self._pending_memory_extractions: dict[str, dict[str, Any]] = {}
        self._session_event_handlers: dict[str, EventHandler] = {}
        self._background_wakeup_tasks: dict[str, asyncio.Task[None]] = {}
        self._prompt_builder = prompt_builder or PromptBuilder()
        self._chat_orchestrator = chat_orchestrator or ChatOrchestrator(
            llm=self._llm,
            session_manager=self._session_manager,
            tool_registry=self._tool_registry,
            prompt_builder=self._prompt_builder,
            skill_registry=self._skill_registry,
            memory_store=self._memory_store,
            tool_approval=tool_approval,
            default_enable_thinking=profile.enable_thinking,
            default_max_turns=config.max_turns,
            context_window=profile.context_window,
            event_handler=event_handler,
            plan_progress_profile=config.fast_profile(),
            background_task_drainer=self._build_background_task_drainer(),
            on_bg_complete=self._on_background_task_completed,
            set_plan_tracker=self.set_plan_tracker,
            tracing_provider=tracing_provider,
            sandbox_enabled=config.sandbox_enabled,
            compactor_factory=build_compactor_factory(
                session_manager=self._session_manager,
                llm=self._llm,
                profile=profile,
                compaction_ratio=config.compaction_ratio,
                event_handler=self._event_handler,
            ),
            compaction_enabled=config.compaction_ratio > 0,
        )
        self.chat = _ChatService(self)
        self._projection_builder_factory = lambda: ProjectionBuilder(self.display_name_for_tool)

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
    def chat_orchestrator(self) -> ChatOrchestrator:
        return self._chat_orchestrator
    @property
    def skill_registry(self) -> SkillRegistry:
        return self._skill_registry
    @property
    def model(self) -> str:
        return self._config.model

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

    def create_session(
        self,
        intent: str = "",
        *,
        user_id: str | None = None,
        model: str | None = None,
        template_id: TemplateId | str = TemplateId.DEFAULT,
        primary_skill_id: str | None = None,
    ) -> str:
        resolved_template_id = coerce_template_id(template_id)
        template = TEMPLATES[resolved_template_id]
        # v2 预校验：主 skill 必须在 registry 中存在，不存在立刻抛错而不是
        # 创建半途再回滚（失败时调用方拿到的错误更清晰）。
        if primary_skill_id is not None and not self._skill_registry.has(primary_skill_id):
            raise ValueError(f"Primary skill '{primary_skill_id}' not found in registry")
        session_id = short_session_id()
        self._session_manager.create_session(
            session_id,
            intent,
            user_id=user_id,
            model=model,
            template_id=resolved_template_id.value,
            primary_skill_id=primary_skill_id,
        )
        user_workspace = self._session_manager.user_workspace(session_id)
        history = self._session_manager.history_store(session_id)
        try:
            sync_builtin_skills(user_workspace)
            synced_from_sources = sync_session_skills(user_workspace, self._skill_registry)
            write_session_skill_sources_manifest(self._session_manager.skill_root(session_id), synced_from_sources)
            if template.init_session is not None:
                template.init_session(user_workspace)
            self._sync_template_skills(user_workspace, template.skill_ids)
            # v2 主 skill 快照：创建后读 registry 里的 meta，快照一份到 session 目录
            if primary_skill_id is not None:
                ensure_primary_skill_ready(session_id=session_id, primary_skill_id=primary_skill_id, user_workspace=user_workspace, session_manager=self._session_manager, skill_registry=self._skill_registry)
            if template.default_mode != ModeId.EXECUTING:
                history.append(
                    {
                        "kind": "mode_change",
                        "loop_name": "root",
                        "data": {
                            "from": ModeId.EXECUTING,
                            "to": template.default_mode,
                        },
                    }
                )
        except Exception:
            self._rollback_session(session_id)
            raise
        return session_id


    def _sync_template_skills(self, user_workspace: Path, skill_ids: tuple[str, ...]) -> None:
        if not skill_ids:
            return
        skills_dir = user_workspace / ".agent" / "skills"
        skills_dir.mkdir(parents=True, exist_ok=True)
        for skill_id in skill_ids:
            meta = self._skill_registry.resolve_skill(skill_id, skills_dir)
            if meta is None:
                raise ValueError(f"未找到模板预加载技能: {skill_id}")

    def get_session(self, session_id: str) -> SessionInfo | None:
        return self._session_manager.index.get(session_id)

    def update_session_shared(self, session_id: str, shared: bool) -> None:
        self._session_manager.index.update_shared(session_id, shared)

    def set_bound_skill(self, session_id: str, skill_id: str) -> bool:
        """ship-attack v2：把 skill_id 作为 session 的"绑定 skill"写入，幂等、原子。

        **入参约定**：`skill_id` 必须是 SkillRegistry 解析后的 **canonical skill id**
        （即 SkillMeta.skill_id），不能是别名、display_name 或用户原始输入。调用方
        （SkillToolProvider / ForkToolProvider / 测试）负责保证这一点；此约定把"别名 →
        canonical"的映射职责集中到 ToolProvider 层，避免存入 DB 的值与 canonical 不一致。

        语义（防并发 + 回滚）：
        1. session 已经有 bound_skill_id → 返回 False，不做任何写入（绑定一次不可变）。
        2. session 还未绑定 → 以 SQLite 原子 UPDATE 仲裁胜出：
           - 未命中（竞态下被其他调用先写）→ 直接返回 False，不碰文件。
           - 命中（本次胜出）→ 写 primary-skill.json。若文件落盘失败，原子 UPDATE
             把 bound_skill_id 归 NULL、intent 还原，避免留下"DB 已绑定但 snapshot
             缺失"的半完成状态。回滚使用 WHERE bound_skill_id=? 防止误伤其他后续绑定。

        skill 不存在时抛 `ValueError`，由调用方处理（通常是静默忽略，首次 bind 是
        best-effort，不能阻断工具调用本身）。
        """
        info = self._session_manager.index.get(session_id)
        if info is None:
            raise ValueError(f"Session '{session_id}' not found")
        if info.bound_skill_id is not None:
            return False
        previous_intent = info.intent
        user_workspace = self._session_manager.user_workspace(session_id)
        skills_dir = user_workspace / ".agent" / "skills"
        skills_dir.mkdir(parents=True, exist_ok=True)
        meta = self._skill_registry.resolve_skill(skill_id, skills_dir)
        if meta is None:
            raise ValueError(f"Skill '{skill_id}' not found while binding")
        # 防御性：ToolProvider 层本应传入 canonical id；若入参与 meta.skill_id 不同，
        # 记 warning 并以 meta.skill_id 为准写入 DB，保证 DB 里存的永远是 canonical。
        canonical_skill_id = meta.skill_id
        if canonical_skill_id != skill_id:
            logger.warning(
                "set_bound_skill 收到非 canonical skill_id: got=%s, canonical=%s; "
                "以 canonical 为准写入",
                skill_id,
                canonical_skill_id,
            )
        from ._engine_primary_skill import build_primary_skill_snapshot

        snapshot = build_primary_skill_snapshot(meta)
        display_name = meta.display_name or canonical_skill_id
        # 先在 SQLite 里以 "WHERE bound_skill_id IS NULL" 原子决出胜者；
        # 未命中即不落盘、不触碰最终路径，彻底避免"败方回滚赢方文件"的竞态。
        updated = self._session_manager.index.bind_skill_once(
            session_id=session_id,
            skill_id=canonical_skill_id,
            intent=display_name,
        )
        if not updated:
            return False
        # 胜出：此时只有本调用会写 primary-skill.json，落盘不会发生竞态覆盖。
        # 若文件写入失败（磁盘满、权限等），回滚 DB 避免半完成状态。
        try:
            self._session_manager.write_primary_skill_snapshot(session_id, snapshot)
        except Exception:
            # WHERE bound_skill_id=? 确保只回滚本次写入，不误伤后续绑定。
            self._session_manager.index.release_bound_skill(
                session_id=session_id,
                expected_skill_id=canonical_skill_id,
                previous_intent=previous_intent,
            )
            raise
        return True

    def _maybe_bind_first_skill(self, session_id: str, skill_id: str) -> str | None:
        """ship-attack v2：供 SkillToolProvider / ForkToolProvider 的 on_first_skill_use
        回调调用的 best-effort 绑定包装。

        作用域守卫：**仅对 TemplateId.SHIP_ATTACK 的 session 触发绑定**。其他模板
        (DEFAULT / SKILL_EDITOR / VIBE_CODING 等) 的会话不受此机制影响，避免把
        "首次触发 skill 自动绑定 + 用 skill 名覆盖 intent" 这种 ship-attack 专属
        语义泄漏到别的流程中污染 bound_skill_id 与 intent。

        返回值：
        - str  = 本次调用**真正**完成首次绑定；返回新 intent 值（= display_name
                 或 canonical skill_id）。ToolProvider 据此 emit session:updated
                 事件，带上 intent 让前端同步 sessions 缓存（否则改名要刷新才能看到）。
        - None = 没有发生绑定（已绑定过 / 非 ship-attack 模板 / skill 未知 / 异常）
        """
        info = self._session_manager.index.get(session_id)
        if info is None or info.template_id != TemplateId.SHIP_ATTACK.value:
            return None
        try:
            bound = self.set_bound_skill(session_id, skill_id)
        except ValueError as exc:
            logger.warning(
                "绑定 skill 失败（跳过）: session=%s, skill=%s, reason=%s",
                session_id,
                skill_id,
                exc,
            )
            return None
        except Exception as exc:  # pragma: no cover - defensive
            logger.warning(
                "绑定 skill 意外异常: session=%s, skill=%s, error=%s",
                session_id,
                skill_id,
                exc,
            )
            return None
        if not bound:
            return None
        # set_bound_skill 成功：从 DB 读最新 intent（已被 bind_skill_once 写为
        # display_name 或 canonical_skill_id），作为 emit payload 传给前端
        info_after = self._session_manager.index.get(session_id)
        return info_after.intent if info_after is not None else skill_id

    def _resolve_session_user_id(self, session_id: str) -> str | None:
        info = self._session_manager.index.get(session_id)
        return info.user_id if info is not None else None

    def list_sessions(
        self,
        *,
        user_id: str | None = None,
        template_id_prefix: str | None = None,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[SessionInfo]:
        return self._session_manager.index.list(
            user_id=user_id,
            template_id_prefix=template_id_prefix,
            limit=limit,
            offset=offset,
        )

    def count_sessions(
        self,
        *,
        user_id: str | None = None,
        template_id_prefix: str | None = None,
    ) -> int:
        return self._session_manager.index.count(
            user_id=user_id,
            template_id_prefix=template_id_prefix,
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
        self._pending_memory_extractions.pop(session_id, None)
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

    def _get_bg_manager(self, session_id: str) -> BackgroundTaskManager | None:
        return self._execution_runtime.background_manager_for_session(session_id)

    def _build_background_task_drainer(self):
        def _get_drainer(session_id: str):
            manager = self._get_bg_manager(session_id)
            if manager is None:
                return None
            return manager.drain_completed

        return _get_drainer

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

    def list_background_tasks(self, session_id: str) -> list[dict[str, Any]]:
        manager = self._get_bg_manager(session_id)
        if manager is None:
            return []
        return [dict(task) for task in manager.list_tasks()]

    def get_tasks(
        self,
        session_id: str,
        *,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]:
        store = self._session_manager.history_store(session_id)
        plan_yaml = extract_plan_yaml_from_history_entries(store.entries(branch_tip=branch_tip))
        return load_tasks_from_plan_yaml(plan_yaml)

    def get_background_task_output(
        self,
        session_id: str,
        task_id: str,
        *,
        tail: int = 100,
    ) -> dict[str, Any] | None:
        manager = self._get_bg_manager(session_id)
        if manager is None:
            return None
        status = manager.get_status(task_id)
        if status is None:
            return None
        output = manager.get_output(task_id, tail=tail)
        return {
            **status,
            "output": output,
        }

    async def stop_background_task(
        self,
        session_id: str,
        task_id: str,
    ) -> dict[str, Any] | None:
        manager = self._get_bg_manager(session_id)
        if manager is None:
            return None
        task = manager.get_status(task_id)
        if task is None:
            return None
        message = await manager.stop(task_id)
        return {
            "message": message,
            "task": manager.get_status(task_id),
        }

    def get_mode(self, session_id: str, *, branch_tip: str | None = None) -> str:
        return self._session_manager.get_mode(session_id, branch_tip=branch_tip)

    async def switch_mode(
        self,
        session_id: str,
        target_mode: ModeId | str,
        *,
        event_handler: EventHandler | None = None,
    ) -> dict[str, Any]:
        history = self._session_manager.history_store(session_id)
        current_mode = ModeId(str(self.get_mode(session_id)))
        resolved_target = ModeId(str(target_mode))
        self._remember_session_event_handler(session_id, event_handler)
        if current_mode == resolved_target:
            return {
                "changed": False,
                "from_mode": current_mode,
                "to_mode": resolved_target,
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
            from_mode=current_mode,
            to_mode=resolved_target,
        )
        return {
            **result,
            "changed": True,
            "from_mode": current_mode,
            "to_mode": resolved_target,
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
            from_mode=current_mode,
            to_mode=ModeId.PLANNING,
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

    async def reap_sandbox_orphans(self) -> None:
        if not self._config.sandbox_enabled:
            return
        cfg = build_sandbox_config(self._config)
        try:
            await DockerSandboxProvider.reap_orphans(
                timeout_sec=cfg.session_cleanup_timeout_sec,
                grace_period_sec=cfg.orphan_grace_period_sec,
            )
        except Exception:
            logger.warning("orphan reap 失败 (non-fatal)", exc_info=True)

    def take_pending_session_title(self, session_id: str) -> dict[str, Any] | None:
        return self._pending_session_titles.pop(session_id, None)

    async def finalize_pending_session_title(
        self,
        session_id: str,
        pending: dict[str, Any] | None,
    ) -> None:
        if not pending:
            return

        session = self.get_session(session_id)
        if session is None or session.intent:
            return

        generated_title = await maybe_generate_session_title(
            self._llm,
            self._profile,
            pending.get("first_user_input", ""),
            pending.get("first_assistant_output", ""),
            trace_context=pending.get("trace_context"),
        )
        if generated_title:
            self._session_manager.index.update_intent(session_id, generated_title)

    def take_pending_memory_extraction(self, session_id: str) -> dict[str, Any] | None:
        return self._pending_memory_extractions.pop(session_id, None)

    async def finalize_pending_memory_extraction(
        self,
        session_id: str,
        pending: dict[str, Any] | None,
    ) -> None:
        if not pending or self._memory_store is None:
            return

        try:
            memories = await extract_memories(
                self._profile,
                pending["messages"],
                llm_client=self._llm,
                trace_context=pending.get("trace_context"),
            )
        except Exception:
            logger.exception("memory extraction failed for session %s", session_id)
            return

        user_id = pending.get("user_id")
        skill_name = pending.get("skill_name")

        # Group new memories by type for batched dedupe
        by_type: dict[str, list[dict[str, str]]] = {}
        for m in memories:
            by_type.setdefault(m["type"], []).append(m)

        for mem_type, new_batch in by_type.items():
            candidates = self._memory_store.find_dedupe_candidates(
                user_id=user_id, skill_name=skill_name, type=mem_type,
            )
            dedupe_results: list[dict[str, Any]] = []
            if candidates:
                try:
                    dedupe_results = await dedupe_memories(
                        self._profile,
                        new_batch,
                        candidates,
                        llm_client=self._llm,
                        trace_context=pending.get("trace_context"),
                    )
                except Exception:
                    logger.warning("[Memory:去重] 去重失败，回退为直接写入", exc_info=True)

            # Build index of dedupe results by new_index
            dedupe_map = {r["new_index"]: r for r in dedupe_results}
            # Valid candidate IDs — reject hallucinated match_ids
            valid_ids = {c["id"] for c in candidates}
            # Track which match_ids have already been updated this round
            # to avoid the second merge overwriting the first
            updated_ids: set[int] = set()

            for i, mem in enumerate(new_batch):
                dr = dedupe_map.get(i)
                if (
                    dr
                    and dr["duplicate"]
                    and dr["match_id"] in valid_ids
                    and dr["match_id"] not in updated_ids
                ):
                    ok = self._memory_store.update_content(
                        dr["match_id"], dr["merged_content"],
                    )
                    if ok:
                        updated_ids.add(dr["match_id"])
                    else:
                        # Target was evicted — fall back to insert
                        self._memory_store.add(
                            type=mem["type"],
                            content=dr["merged_content"],
                            source_session=session_id,
                            user_id=user_id,
                            skill_name=skill_name,
                        )
                else:
                    # Not duplicate / invalid match_id / already merged → add new
                    self._memory_store.add(
                        type=mem["type"],
                        content=mem["content"],
                        source_session=session_id,
                        user_id=user_id,
                        skill_name=skill_name,
                    )

    def _register_builtin_providers(self, runtime: Any) -> None:
        self._tool_registry.register(BuiltinToolProvider(self._session_manager))
        if isinstance(runtime, CommandRunner):
            self._tool_registry.register(
                BashToolProvider(
                    runtime,
                    on_bg_complete=self._on_background_task_completed,
                    sandbox_enabled=self._config.sandbox_enabled,
                )
            )
        if isinstance(runtime, FileSystem):
            self._tool_registry.register(
                FileToolProvider(runtime, sandbox_enabled=self._config.sandbox_enabled),
            )
        if isinstance(runtime, SkillRunner):
            sandbox_resolver = None
            if hasattr(runtime, "runtime_for_session"):
                def sandbox_resolver(sid: str, _rt: Any = runtime) -> Any:
                    return _rt.runtime_for_session(sid)
            self._tool_registry.register(SkillToolProvider(
                self._skill_registry,
                runtime,
                runtime_resolver=sandbox_resolver,
                session_workspace_resolver=self._session_manager.user_workspace,
                session_skill_root_resolver=self._session_manager.skill_root,
                memory_store=self._memory_store,
                user_id_resolver=self._resolve_session_user_id,
                registry_token_resolver=self._resolve_session_registry_token,
                on_first_skill_use=self._maybe_bind_first_skill,
            ))
        self._tool_registry.register(
            ForkToolProvider(
                self._spawn_fork_agent,
                tool_registry=self._tool_registry,
                get_plan_tracker=self._get_plan_tracker,
            )
        )
        brave_key = os.environ.get("BRAVE_SEARCH_API_KEY")
        if brave_key:
            self._tool_registry.register(
                SearchToolProvider(
                    api_key=brave_key,
                    base_url=os.environ.get("BRAVE_SEARCH_BASE_URL", "https://api.search.brave.com"),
                )
            )

    def _create_sandbox_provider(
        self, *, root: Path | None = None, session_id: str = "",
    ) -> SandboxProvider | None:
        if not self._config.sandbox_enabled:
            return None
        return DockerSandboxProvider(
            root or self._workspace,
            bg_logs_dir=self._session_manager.bg_logs_dir(session_id) if session_id else None,
            skills_root=self._sandbox_skills_root,
            image=self._config.sandbox_image,
            event_handler=self._event_handler,
            session_id=session_id,
            config=build_sandbox_config(self._config),
        )

    async def _spawn_fork_agent(self, request: ForkRequest) -> ToolResult:
        return await spawn_fork_agent(
            request=request,
            session_manager=self._session_manager,
            skill_registry=self._skill_registry,
            prompt_builder=self._prompt_builder,
            llm=self._llm,
            event_handler=self._event_handler,
            sandbox_enabled=self._config.sandbox_enabled,
            tracing_provider=self._tracing_provider,
            memory_store=self._memory_store,
            on_entry=lambda loop_name, entry: (
                request.context.persist_entry(loop_name, entry)
                if request.context.persist_entry is not None
                else self._record_fork_entry(
                    request.context.session_id,
                    loop_name,
                    entry,
                )
            ),
            on_child_pause=self._set_fork_pause_state,
            tool_registry_token=self._resolve_session_registry_token(request.context.session_id),
        )

    def _event_handler_for_session(self, session_id: str) -> EventHandler | None:
        return self._session_event_handlers.get(session_id, self._event_handler)

    def _has_running_chat(self, session_id: str) -> bool:
        task = self._chat_orchestrator.running_tasks.get(session_id)
        return task is not None and not task.done()

    def _build_background_completion_message(self, status: dict[str, Any]) -> str:
        task_id = str(status.get("id") or status.get("task_id") or "").strip() or "unknown"
        state = str(status.get("status") or "").strip() or "done"
        exit_code = status.get("exit_code")
        description = str(status.get("description") or "").strip()
        command = str(status.get("command") or "").strip()
        summary = description or command or task_id
        exit_suffix = f"，退出码 {exit_code}" if exit_code is not None else ""
        return (
            "<system-notification>"
            f"后台任务 {task_id} 已完成，状态 {state}{exit_suffix}。"
            f"任务：{summary}"
            "</system-notification>"
        )

    def _on_background_task_completed(self, session_id: str, status: dict[str, Any]) -> None:
        if self.get_session(session_id) is None:
            return
        if self._has_running_chat(session_id):
            return
        existing = self._background_wakeup_tasks.get(session_id)
        if existing is not None and not existing.done():
            return

        async def _wake() -> None:
            try:
                if self.get_session(session_id) is None or self._has_running_chat(session_id):
                    return
                await self.chat(
                    session_id,
                    self._build_background_completion_message(status),
                    event_handler=self._event_handler_for_session(session_id),
                )
                pending_title = self.take_pending_session_title(session_id)
                pending_memory = self.take_pending_memory_extraction(session_id)
                await self.finalize_pending_session_title(session_id, pending_title)
                await self.finalize_pending_memory_extraction(session_id, pending_memory)
            except RuntimeError as exc:
                if "already running" not in str(exc):
                    logger.exception(
                        "Failed to resume chat after background completion for session %s",
                        session_id,
                    )
            except Exception:
                logger.exception(
                    "Failed to resume chat after background completion for session %s",
                    session_id,
                )

        task = asyncio.create_task(_wake(), name=f"bg-wakeup:{session_id}")
        self._background_wakeup_tasks[session_id] = task

        def _cleanup(done_task: asyncio.Task[None]) -> None:
            if self._background_wakeup_tasks.get(session_id) is done_task:
                self._background_wakeup_tasks.pop(session_id, None)

        task.add_done_callback(_cleanup)
