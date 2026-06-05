"""Runtime, sandbox, and tool provider helpers for Engine."""

from __future__ import annotations

import asyncio
import logging
import os
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler
from blade_agent.core.protocols.execution import CommandRunner, FileSystem, SkillRunner
from blade_agent.core.runtime.types import ToolResult

from ._engine_helpers import build_sandbox_config, spawn_fork_agent
from .sandbox import DockerSandboxProvider, SandboxProvider
from .tool_host import (
    BashToolProvider,
    BuiltinToolProvider,
    FileToolProvider,
    ForkRequest,
    ForkToolProvider,
    JinaWebFetchProvider,
    SearchToolProvider,
    SkillToolProvider,
)

logger = logging.getLogger(__name__)

_DEFAULT_USER_FILES_ROOT = "/opt/box/files/users"


def _get_user_files_root() -> Path:
    return Path(os.environ.get("BLADE_USER_FILES_ROOT", "").strip() or _DEFAULT_USER_FILES_ROOT)


def _resolve_user_home_host_path(session: Any | None) -> Path | None:
    """通过 session.user_id（不可伪造的 oauth sub）查询 blade-os 获取用户文件目录。"""
    if session is None or not getattr(session, "user_id", None):
        return None

    user_files_root = _get_user_files_root()

    # 本地开发：BLADE_USER_FILES_ROOT 已配置但没有 BLADE_OS_BASE_URL 时，
    # 用 session.user_id 的哈希映射到本地用户目录（跳过 API 调用）。
    base_url = os.environ.get("BLADE_OS_BASE_URL", "").strip()
    if not base_url:
        custom_root = os.environ.get("BLADE_USER_FILES_ROOT", "").strip()
        if custom_root and user_files_root.is_dir():
            # 优先精确匹配 user_id 对应的目录
            user_dirs = sorted(
                (child for child in user_files_root.iterdir() if child.is_dir() and child.name.isdigit()),
                key=lambda p: p.name,
            )
            if not user_dirs:
                return None
            # 用 user_id 哈希稳定映射到某个目录（单用户时就是唯一那个）
            idx = hash(session.user_id) % len(user_dirs)
            path = user_dirs[idx]
            logger.info("本地开发模式: user=%s 映射到用户文件目录 %s", session.user_id, path)
            return path
        return None

    service_token = os.environ.get("BLADE_OS_SERVICE_TOKEN", "").strip()
    try:
        import httpx
        headers = {"Authorization": f"Bearer {service_token}"} if service_token else {}
        with httpx.Client(base_url=base_url, timeout=5) as client:
            resp = client.get(f"/api/v1/internal/resolve-user?sub={session.user_id}", headers=headers)
        if resp.status_code >= 400:
            return None
        os_user_id = resp.json().get("user_id")
    except Exception:
        logger.warning("blade-os user_id 解析失败: user=%s", session.user_id, exc_info=True)
        return None
    if os_user_id is None:
        return None
    path = user_files_root / str(os_user_id)
    if not path.is_dir():
        logger.error(
            "用户文件目录不存在: %s — blade-os 已配置(BLADE_OS_BASE_URL=%s)但共享目录未挂载，"
            "sandbox 将无法与文件管理器共享文件。请检查 box-deploy 是否挂载了 /opt/box/files。",
            path, base_url,
        )
        return None
    return path


class EngineRuntimeMixin:
    def _register_builtin_providers(self, runtime: Any) -> None:
        self._tool_registry.register(
            BuiltinToolProvider(
                enable_html_render_tool=self._config.enable_html_render_tool,
            )
        )
        if isinstance(runtime, CommandRunner):
            self._tool_registry.register(
                BashToolProvider(
                    runtime,
                    on_bg_complete=self._on_background_task_completed,
                    sandbox_enabled=self._config.sandbox_enabled,
                    env_resolver=self._resolve_tool_env,
                    background_handle_allocator=self._ensure_background_task_handle,
                )
            )
        if isinstance(runtime, FileSystem):
            self._tool_registry.register(
                FileToolProvider(
                    runtime,
                    sandbox_enabled=self._config.sandbox_enabled,
                    tool_result_image_mode=self._config.tool_result_image_mode,
                ),
            )
        if isinstance(runtime, SkillRunner):
            sandbox_resolver = None
            if hasattr(runtime, "runtime_for_session"):

                def sandbox_resolver(sid: str, _rt: Any = runtime) -> Any:
                    return _rt.runtime_for_session(sid)

            self._tool_registry.register(
                SkillToolProvider(
                    self._skill_registry,
                    runtime,
                    runtime_resolver=sandbox_resolver,
                    session_workspace_resolver=self._session_manager.sandbox_workspace_for_session,
                    session_skill_root_resolver=self._session_manager.sandbox_skill_root,
                    memory_store=self._memory_store,
                    user_id_resolver=self._resolve_session_user_id,
                    memory_enabled_resolver=self._is_session_memory_enabled,
                    registry_token_resolver=self._resolve_session_registry_token,
                    session_only_resolver=self._is_solution_session,
                    on_first_skill_use=self._maybe_bind_first_skill,
                    env_resolver=self._resolve_tool_env,
                )
            )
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
        jina_key = os.environ.get("JINA_API_KEY", "").strip()
        if jina_key:
            jina_base_url = os.environ.get("JINA_BASE_URL", "").strip()
            kwargs: dict[str, Any] = {"api_key": jina_key}
            if jina_base_url:
                kwargs["base_url"] = jina_base_url
            self._tool_registry.register(JinaWebFetchProvider(**kwargs))

    def _create_sandbox_provider(
        self,
        *,
        root: Path | None = None,
        session_id: str = "",
    ) -> SandboxProvider | None:
        if not self._config.sandbox_enabled:
            return None
        session = self._session_manager.index.get(session_id) if session_id else None
        sandbox_ports = (
            [
                (int(port["host_port"]), int(port["container_port"]))
                for port in self._session_manager.read_sandbox_ports(session_id)
            ]
            if session_id
            else []
        )
        user_home_host_path = _resolve_user_home_host_path(session)
        if user_home_host_path is not None and session is not None and session.user_id:
            self._session_manager.register_user_home(session.user_id, user_home_host_path)
        # 注册 user_home 后重新计算 workspace，确保使用「智能助手工作空间/{session_id}」
        effective_root = (
            self._session_manager.sandbox_workspace_for_session(session_id)
            if session_id
            else root or self._workspace
        )
        return DockerSandboxProvider(
            effective_root,
            bg_logs_dir=self._session_manager.bg_logs_dir(session_id) if session_id else None,
            skills_root=self._sandbox_skills_root,
            image=self._config.sandbox_image,
            event_handler=self._event_handler,
            session_id=session_id,
            config=build_sandbox_config(self._config),
            user_id=session.user_id if session is not None else None,
            is_persistent=session.is_persistent if session is not None else False,
            port_bindings=sandbox_ports,
            user_home_host_path=user_home_host_path,
        )

    async def _spawn_fork_agent(self, request: ForkRequest) -> ToolResult:
        return await spawn_fork_agent(
            request=request,
            session_manager=self._session_manager,
            skill_registry=self._skill_registry,
            solution_registry=self._solution_registry,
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
            session_access_host_resolver=self._resolve_session_access_host,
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
                pending_memory = self.take_pending_memory_extraction(session_id, force=True)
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
