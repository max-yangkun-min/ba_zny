"""Host service assembly entrypoint."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import shutil
from pathlib import Path
from typing import Any

import yaml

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

from ._engine_helpers import (
    extract_message_text,
    maybe_generate_session_title,
    short_session_id,
    spawn_fork_agent,
    sync_builtin_skills,
)

from .execution import SessionExecutionRuntime
from .llm import EngineConfig, OpenAICompatLLMClient
from .memory import (
    _MULTI_SKILL,
    MemoryStore,
    dedupe_memories,
    detect_skill_from_messages,
    extract_memories,
    should_extract,
)
from .orchestrator import (
    ChatOrchestrator,
    ChatRequest,
    ChatResult,
    PromptBuilder,
    extract_plan_yaml_from_history_entries,
    load_tasks_from_plan_yaml,
)
from .projections import ProjectionBuilder
from .sandbox import DockerSandboxProvider, SandboxConfig, SandboxProvider
from .sessions import (
    SessionInfo,
    SessionManager,
    SessionStatus,
    is_skill_editor_entry_type,
)
from .skills import SkillMeta, SkillRegistry, canonical_to_disk, resolve_skill_id
from .tool_host import (
    BashToolProvider,
    BuiltinToolProvider,
    FileToolProvider,
    ForkRequest,
    ForkToolProvider,
    SkillToolProvider,
    ToolRegistry,
)
from .tracing import create_tracing_provider

logger = logging.getLogger(__name__)


class Engine:
    """Compose host services and expose a small public API."""

    _SKILL_REF_RE = re.compile(r"\[\[([^\]]+)\]\]")

    def __init__(
        self,
        skills_path: Path,
        workspace_path: Path,
        config: EngineConfig,
        *,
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
        self._skills_path = Path(skills_path).resolve()
        self._workspace = Path(workspace_path).resolve()
        self._config = config
        self._event_handler = event_handler
        self._skills_path.mkdir(parents=True, exist_ok=True)
        self._workspace.mkdir(parents=True, exist_ok=True)

        profile = config.create_profile()
        self._profile = profile
        self._session_manager = session_manager or SessionManager(
            self._workspace,
            default_model=profile.model,
        )
        self._llm = llm_client or OpenAICompatLLMClient(profile)
        tracing_provider = create_tracing_provider()
        if tracing_provider is not None:
            self._llm = TracingLLMClient(self._llm, tracing_provider)
        self._tracing_provider = tracing_provider
        self._skill_registry = skill_registry or SkillRegistry(self._skills_path)
        self._execution_runtime: ExecutionRuntime = execution_runtime or SessionExecutionRuntime(
            self._workspace,
            session_dir_resolver=self._session_manager.session_dir,
            sandbox_provider_factory=lambda root, session_id: self._create_sandbox_provider(
                root=root,
                session_id=session_id,
            ),
        )
        self._plan_trackers: dict[str, Any] = {}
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
            event_handler=event_handler,
            plan_progress_profile=config.fast_profile(),
            background_task_drainer=self._build_background_task_drainer(),
            on_bg_complete=self._on_background_task_completed,
            set_plan_tracker=self.set_plan_tracker,
            tracing_provider=tracing_provider,
        )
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
        entry_type: str | None = None,
    ) -> str:
        session_id = short_session_id()
        self._session_manager.create_session(
            session_id,
            intent,
            user_id=user_id,
            model=model,
            entry_type=entry_type,
        )
        try:
            sync_builtin_skills(self._session_manager.session_dir(session_id))
            if is_skill_editor_entry_type(entry_type):
                self._initialize_skill_editor_session(session_id)
        except Exception:
            self._rollback_session(session_id)
            raise
        return session_id

    def _initialize_skill_editor_session(self, session_id: str) -> None:
        from .skills import SKILL_ID_FILENAME

        skill_data = self.get_session_sandbox(session_id).resolve() / "skill_data"
        skill_name = "skill_data"
        skill_description = ""

        skill_data.mkdir(parents=True, exist_ok=True)
        (skill_data / "resource" / "agent").mkdir(parents=True, exist_ok=True)
        (skill_data / "resource" / "datasource").mkdir(parents=True, exist_ok=True)
        (skill_data / "resource" / "knowledge").mkdir(parents=True, exist_ok=True)
        (skill_data / "resource" / "tool").mkdir(parents=True, exist_ok=True)
        (skill_data / "scripts").mkdir(parents=True, exist_ok=True)

        skill_md_content = f"""---
name: {skill_name}
description: "{skill_description}"
---

# {skill_name}
"""
        (skill_data / "SKILL.md").write_text(skill_md_content, encoding="utf-8")
        (skill_data / SKILL_ID_FILENAME).write_text(skill_name, encoding="utf-8")
        (skill_data / "tools.py").write_text("__all__ = []\n", encoding="utf-8")

    def get_session(self, session_id: str) -> SessionInfo | None:
        return self._session_manager.index.get(session_id)

    def _resolve_session_user_id(self, session_id: str) -> str | None:
        info = self._session_manager.index.get(session_id)
        return info.user_id if info is not None else None

    def list_sessions(
        self,
        *,
        user_id: str | None = None,
        entry_type_prefix: str | None = None,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[SessionInfo]:
        return self._session_manager.index.list(
            user_id=user_id,
            entry_type_prefix=entry_type_prefix,
            limit=limit,
            offset=offset,
        )

    def count_sessions(
        self,
        *,
        user_id: str | None = None,
        entry_type_prefix: str | None = None,
    ) -> int:
        return self._session_manager.index.count(
            user_id=user_id,
            entry_type_prefix=entry_type_prefix,
        )

    def delete_session(self, session_id: str) -> bool:
        """同步删除 session，并执行完整的 runtime/sandbox 清理。

        在同步上下文中直接运行异步清理链路；在已有事件循环中要求调用方改用
        ``delete_session_async()``，避免保留一条语义不完整的旧路径。
        """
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

    def _rollback_session(self, session_id: str) -> None:
        """Best-effort session cleanup for create_session rollback.

        Works in both sync and async contexts: uses the sync drop_session path
        (background stop + fire-and-forget sandbox cleanup) so it never raises
        RuntimeError under a running event loop.
        """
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

    async def chat(
        self,
        session_id: str,
        message: Any,
        *,
        model_override: str | None = None,
        thinking_override: bool | None = None,
        branch_tip: str | None = None,
        event_handler: EventHandler | None = None,
        askuser_answer: dict[str, Any] | None = None,
    ) -> ChatResult:
        self._remember_session_event_handler(session_id, event_handler)
        if self.get_session(session_id) is not None:
            sync_builtin_skills(self._session_manager.session_dir(session_id))
        next_branch_tip = branch_tip
        if askuser_answer is not None:
            history = self._session_manager.history_store(session_id)
            next_branch_tip = history.append(
                {
                    "kind": "ask_user_answer",
                    "loop_name": "root",
                    "data": dict(askuser_answer),
                },
                branch_tip=branch_tip,
            )
        session = self.get_session(session_id)
        pre_history_entries = self._session_manager.history_store(session_id).entries(
            branch_tip=next_branch_tip
        )
        interaction_start = len(pre_history_entries)
        should_generate_title = (
            not any(entry.get("kind") == "message" for entry in pre_history_entries)
            and not (session.intent if session is not None else "")
        )
        # Activate session context so SessionExecutionRuntime routes
        # by session_id rather than parsing paths.
        activate = getattr(self._execution_runtime, "activate_session", None)
        ctx = activate(session_id) if activate is not None else contextlib.nullcontext()
        with ctx:
            result = await self._chat_orchestrator.chat(
                ChatRequest(
                    session_id=session_id,
                    message=message,
                    model_override=model_override,
                    thinking_override=thinking_override,
                    branch_tip=next_branch_tip,
                ),
                event_handler=event_handler,
            )
            self._queue_post_chat_tasks(
                session_id,
                message=message,
                interaction_start=interaction_start,
                should_generate_title=should_generate_title,
                interaction_messages=result.interaction_messages,
                trace_context=result.trace_context,
            )
            return result

    def answer_agent_question(
        self,
        session_id: str,
        agent_id: str,
        answer: str,
    ) -> None:
        history = self._session_manager.history_store(session_id)
        history.append(
            {
                "kind": "ask_user_answer",
                "loop_name": "root",
                "data": {
                    "agent_id": agent_id,
                    "answer": answer,
                },
            }
        )

    def search_skills(self, query: str, *, top_k: int = 10) -> list[Any]:
        return [
            self._skill_search_result(meta)
            for meta in self._skill_registry.search(query, top_k=top_k)
        ]

    def list_skills(self) -> list[dict[str, Any]]:
        skills = sorted(
            self._skill_registry.all_unique(),
            key=lambda meta: meta.skill_id.lower(),
        )
        return [self._skill_summary(meta) for meta in skills]

    def get_skill(self, skill_name: str) -> dict[str, Any] | None:
        if self._skill_registry.has(skill_name):
            meta = self._skill_registry.get(skill_name)
            content = self._skill_registry.get_content(skill_name)
            return self._skill_detail(meta, content)

        content = self._skill_registry.fetch_remote_content(skill_name)
        if content is None:
            return None
        return {
            "skill_id": skill_name,
            "dir_name": canonical_to_disk(skill_name),
            "description": "",
            "path": "",
            "references": self._extract_skill_references(content),
            "local": False,
            "content": content,
        }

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

    def get_skill_stats(self, session_id: str) -> dict[str, Any]:
        session_skills = self._skill_registry.get_session_skills(
            self._session_manager.session_dir(session_id)
        )
        remote_connected, remote_skill_count = self._skill_registry.check_remote()
        return {
            "loaded_skill_count": len(session_skills),
            "loaded_skill_names": [skill.skill_id for skill in session_skills],
            "remote_connected": remote_connected,
            "remote_skill_count": remote_skill_count,
        }

    def list_session_skills(self, session_id: str) -> list[dict[str, Any]]:
        session_dir = self._session_manager.session_dir(session_id)
        return [
            self._skill_summary(meta)
            for meta in self._skill_registry.get_session_skills(session_dir)
        ]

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

    def reset_skill_test(
        self,
        session_id: str,
        source_session_id: str | None = None,
    ) -> bool:
        session = self.get_session(session_id)
        if session is None:
            return False

        session_dir = self._session_manager.session_dir(session_id)
        agent_dir = session_dir / ".agent"
        skills_dir = agent_dir / "skills"

        for child in ("session.jsonl", "subagents", "tool-results"):
            path = agent_dir / child
            if path.is_dir():
                shutil.rmtree(path)
            elif path.exists():
                path.unlink()

        if skills_dir.exists():
            shutil.rmtree(skills_dir)
        skills_dir.mkdir(parents=True, exist_ok=True)

        config = self._session_manager.get_session_config(session_id)
        history = self._session_manager.history_store(session_id)
        history.create_header(
            session_id=session_id,
            model=config.model,
            intent=session.intent,
        )
        self._session_manager.index.update_status(session_id, SessionStatus.CREATED)

        if source_session_id is None:
            return True

        source_skill_dir = self._session_manager.session_dir(source_session_id) / "skill_data"
        skill_md = source_skill_dir / "SKILL.md"
        if not source_skill_dir.is_dir() or not skill_md.is_file():
            return False

        from .skills import _extract_skill_meta_from_content

        content = skill_md.read_text(encoding="utf-8")
        skill_name, _ = _extract_skill_meta_from_content(content, fallback_name="skill_data")
        skill_id = resolve_skill_id(source_skill_dir, skill_name) or skill_name
        shutil.copytree(
            source_skill_dir,
            skills_dir / canonical_to_disk(skill_id),
            dirs_exist_ok=True,
        )
        return True

    def get_mode(self, session_id: str, *, branch_tip: str | None = None) -> str:
        return self._session_manager.get_mode(session_id, branch_tip=branch_tip)

    def enter_planning_mode(
        self,
        session_id: str,
        *,
        event_handler: EventHandler | None = None,
    ) -> None:
        history = self._session_manager.history_store(session_id)
        history.append({"kind": "planning_enter", "loop_name": "root"})
        self._remember_session_event_handler(session_id, event_handler)
        emit(event_handler or self._event_handler, "planning:enter", session_id, loop_name="root")

    async def exit_planning_mode(
        self,
        session_id: str,
        *,
        event_handler: EventHandler | None = None,
    ) -> dict[str, Any]:
        history = self._session_manager.history_store(session_id)
        session_dir = self._session_manager.session_dir(session_id)
        self._remember_session_event_handler(session_id, event_handler)
        plan_path = session_dir / "PLAN.yaml"
        plan_yaml = plan_path.read_text(encoding="utf-8") if plan_path.exists() else ""
        tasks = load_tasks_from_plan_yaml(plan_yaml)
        summary = self._build_plan_summary(plan_yaml)
        history.append({"kind": "planning_exit", "loop_name": "root", "data": {}})
        history.append(
            {
                "kind": "plan_status",
                "loop_name": "root",
                "data": {
                    "plan_yaml": plan_yaml,
                    "statuses": {},
                },
            }
        )
        history.append(
            {
                "kind": "planning_summary",
                "loop_name": "root",
                "message": {
                    "role": "user",
                    "content": f"<planning-summary>\n{summary}\n</planning-summary>",
                },
            }
        )
        session = self._session_manager.index.get(session_id)
        if session is not None:
            self._session_manager.index.update_status(
                session_id,
                session.status,
                plan_summary=summary,
            )
        emit(event_handler or self._event_handler, "planning:exit", session_id, loop_name="root")
        emit(
            event_handler or self._event_handler,
            "task:synced",
            session_id,
            tasks=tasks,
        )
        return {"summary_length": len(summary), "task_count": len(tasks)}

    def get_session_sandbox(self, session_id: str) -> Path:
        return self._session_manager.session_dir(session_id)

    def get_messages(
        self,
        session_id: str,
        *,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]:
        builder = self._projection_builder_factory()
        store = self._session_manager.history_store(session_id)
        turns = builder.from_history(store, branch_tip)
        for index, turn in enumerate(turns, start=1):
            turn.sequence = index
        return [turn.model_dump(mode="json") for turn in turns]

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
        return store.checkout(checkpoint_id, position)

    async def switch_branch(self, session_id: str, checkpoint_id: str) -> dict[str, Any]:
        store = self._session_manager.history_store(session_id)
        if checkpoint_id not in set(store.branches):
            raise ValueError(f"Branch tip '{checkpoint_id}' not found")
        store.checkout(checkpoint_id, "turn_end")
        return {"id": checkpoint_id, "leaf_id": checkpoint_id}

    def list_resumable_sessions(self) -> list[SessionInfo]:
        return self._session_manager.index.list_resumable()

    async def reap_sandbox_orphans(self) -> None:
        if not self._config.sandbox_enabled:
            return
        cfg = SandboxConfig(image_prefix=self._config.sandbox_image_prefix)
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
                    self._memory_store.update_content(
                        dr["match_id"], dr["merged_content"],
                    )
                    updated_ids.add(dr["match_id"])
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
                BashToolProvider(runtime, on_bg_complete=self._on_background_task_completed)
            )
        if isinstance(runtime, FileSystem):
            self._tool_registry.register(FileToolProvider(runtime))
        if isinstance(runtime, SkillRunner):
            sandbox_resolver = None
            if hasattr(runtime, "runtime_for_session"):
                def sandbox_resolver(sid: str, _rt: Any = runtime) -> Any:
                    return _rt.runtime_for_session(sid)
            self._tool_registry.register(SkillToolProvider(
                self._skill_registry,
                runtime,
                runtime_resolver=sandbox_resolver,
                memory_store=self._memory_store,
                user_id_resolver=self._resolve_session_user_id,
            ))
        self._tool_registry.register(
            ForkToolProvider(
                self._spawn_fork_agent,
                tool_registry=self._tool_registry,
                get_plan_tracker=self._get_plan_tracker,
            )
        )

    def _create_sandbox_provider(
        self,
        *,
        root: Path | None = None,
        session_id: str = "",
    ) -> SandboxProvider | None:
        if not self._config.sandbox_enabled:
            return None
        return DockerSandboxProvider(
            root or self._workspace,
            image_prefix=self._config.sandbox_image_prefix,
            event_handler=self._event_handler,
            session_id=session_id,
            skills_root=self._skills_path,
            config=SandboxConfig(image_prefix=self._config.sandbox_image_prefix),
        )

    @classmethod
    def _extract_skill_references(cls, content: str) -> list[str]:
        seen: set[str] = set()
        references: list[str] = []
        for match in cls._SKILL_REF_RE.finditer(content):
            reference = match.group(1).strip()
            if not reference or reference in seen:
                continue
            seen.add(reference)
            references.append(reference)
        return references

    def _skill_search_result(self, meta: SkillMeta) -> dict[str, Any]:
        return {
            "skill_id": meta.skill_id,
            "dir_name": meta.dir_name,
            "description": meta.description,
            "local": meta.local,
        }

    def _skill_summary(self, meta: SkillMeta) -> dict[str, Any]:
        content = Path(meta.md_path).read_text(encoding="utf-8") if meta.md_path else ""
        return {
            "skill_id": meta.skill_id,
            "dir_name": meta.dir_name,
            "description": meta.description,
            "path": meta.md_path,
            "references": self._extract_skill_references(content),
            "local": meta.local,
        }

    def _skill_detail(self, meta: SkillMeta, content: str) -> dict[str, Any]:
        detail = self._skill_summary(meta)
        detail["content"] = content
        return detail

    def _queue_post_chat_tasks(
        self,
        session_id: str,
        *,
        message: Any,
        interaction_start: int,
        should_generate_title: bool,
        interaction_messages: tuple[dict[str, Any], ...] | None = None,
        trace_context: dict[str, str] | None = None,
    ) -> None:
        history = self._session_manager.history_store(session_id)
        if interaction_messages is None:
            interaction_messages_list = [
                entry["message"]
                for entry in history.entries()[interaction_start:]
                if isinstance(entry, dict) and "message" in entry
            ]
        else:
            interaction_messages_list = list(interaction_messages)

        if should_generate_title:
            first_assistant_output = next(
                (
                    extract_message_text(entry.get("content", ""))
                    for entry in interaction_messages_list
                    if entry.get("role") == "assistant"
                ),
                "",
            )
            self._pending_session_titles[session_id] = {
                "first_user_input": extract_message_text(message),
                "first_assistant_output": first_assistant_output,
                "trace_context": dict(trace_context or {}),
            }

        if not self._config.enable_memory or self._memory_store is None:
            return
        # Full history for the >= 4 message gate; current interaction only
        # for signal detection — avoids re-triggering extraction on every
        # turn once a correction keyword appeared anywhere in the session.
        all_messages = [
            entry["message"]
            for entry in history.entries()
            if isinstance(entry, dict) and "message" in entry
        ]
        if not should_extract(all_messages, interaction_messages_list):
            return

        detected_skill = detect_skill_from_messages(interaction_messages_list)
        if detected_skill is None:
            detected_skill = detect_skill_from_messages(all_messages)
            if detected_skill == _MULTI_SKILL:
                detected_skill = None
        if detected_skill == _MULTI_SKILL:
            return

        session = self.get_session(session_id)
        self._pending_memory_extractions[session_id] = {
            "messages": all_messages,
            "user_id": session.user_id if session is not None else None,
            "skill_name": detected_skill,
            "trace_context": dict(trace_context or {}),
        }

    async def _spawn_fork_agent(self, request: ForkRequest) -> ToolResult:
        return await spawn_fork_agent(
            request=request,
            session_manager=self._session_manager,
            skill_registry=self._skill_registry,
            prompt_builder=self._prompt_builder,
            llm=self._llm,
            event_handler=self._event_handler,
            tracing_provider=self._tracing_provider,
            memory_store=self._memory_store,
        )

    @staticmethod
    def _build_plan_summary(plan_yaml: str) -> str:
        if not plan_yaml.strip():
            return "（规划阶段无产出）"
        try:
            data = yaml.safe_load(plan_yaml)
        except yaml.YAMLError as exc:
            return f"计划文件存在 YAML 语法错误：{exc}"
        if not isinstance(data, dict):
            return "计划文件格式无效"
        title = str(data.get("title") or "").strip()
        objective = str(data.get("objective") or "").strip()
        lines = ["## 计划摘要"]
        if title:
            lines.append(f"标题: {title}")
        if objective:
            lines.append(f"目标: {objective}")
        lines.append("已记录 PLAN.yaml，可开始执行。")
        return "\n".join(lines)

    def _remember_session_event_handler(
        self,
        session_id: str,
        event_handler: EventHandler | None,
    ) -> None:
        if event_handler is None:
            return
        self._session_event_handlers[session_id] = event_handler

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
        exit_suffix = ""
        if exit_code is not None:
            exit_suffix = f"，退出码 {exit_code}"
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
