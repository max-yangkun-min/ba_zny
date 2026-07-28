"""Session state and solution registry helpers for Engine."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from pathlib import Path
from typing import Any

from blade_agent.core.protocols.execution import EnvResolver

from .sessions import SessionInfo
from .solutions import Solution, SolutionNotFound, SolutionRegistry
from .solutions.manifest import SolutionLoadError

logger = logging.getLogger(__name__)


class EngineSessionStateMixin:
    @property
    def solution_registry(self) -> SolutionRegistry:
        return self._solution_registry

    @property
    def user_solutions_root(self) -> Path:
        return self._user_solutions_root

    def ensure_solution_from_registry(self, registry_id: str) -> str:
        """按 ``org/name`` 从 skill_registry 下载并热加载注册;返回本地 solution id。"""
        from .solutions.remote_sync import (
            RemoteSolutionError,
            RemoteSolutionManifestError,
            download_and_unpack,
            resolve_registry_coord,
            strip_package_path,
        )

        raw = (registry_id or "").strip().strip("/")
        name = raw.rsplit("/", 1)[-1]
        try:
            coord = resolve_registry_coord(raw)
            local_id = download_and_unpack(
                coord, user_solutions_root=self._user_solutions_root
            )
        except RemoteSolutionManifestError:
            # 内容非法是在 download_and_unpack 清掉旧目录之后才发现的,此时回退到
            # "已装好的旧方案"只会返回一个没有文件的幻影,下次重扫或重启就消失。
            # 传输失败发生在删除之前,旧目录还在,所以下面那条回退依然安全。
            raise
        except RemoteSolutionError:
            if name in self._solution_registry:
                return name
            raise
        self.reload_solution_registry()
        if local_id not in self._solution_registry:
            registry = self._solution_registry
            # 注册失败时 registry 以目录名记录原因,目录名与 manifest id 可能不同。
            invalid = registry.list_invalid()
            reason = invalid.get(local_id) or invalid.get(name) or "未知原因"
            cause = registry.invalid_error(local_id) or registry.invalid_error(name)
            if isinstance(cause, SolutionLoadError):
                # 下载成功但内容校验没过(例如 role.yaml / ui.json 不合法),
                # 和 solution.yaml 非法同属内容错误,不能再退化成服务端故障。
                raise RemoteSolutionManifestError(
                    strip_package_path(reason, self._user_solutions_root / name),
                    registry_id=coord,
                ) from cause
            # 其余情况(权限、IO、依赖异常,或压根没记下原因)是加载环境的问题,
            # 保持服务端故障语义,不要把真实故障伪装成内容错误埋掉告警。
            raise RemoteSolutionError(f"注册失败: {local_id} — {reason}") from cause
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

    def set_bound_skill(self, session_id: str, skill_id: str) -> bool:
        """ship-attack v2：首次绑定 skill 的原子写入入口。"""
        from ._engine_bound_skill import set_bound_skill

        return set_bound_skill(self, session_id, skill_id)

    def _maybe_bind_first_skill(self, session_id: str, skill_id: str) -> str | None:
        """供 SkillToolProvider.on_first_skill_use 回调调用的 best-effort 包装。"""
        from ._engine_bound_skill import maybe_bind_first_skill

        return maybe_bind_first_skill(self, session_id, skill_id)

    def _sync_template_skills(self, skills_dir: Path, skill_ids: tuple[str, ...]) -> None:
        if not skill_ids:
            return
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

    def _resolve_session_user_id(self, session_id: str) -> str | None:
        info = self._session_manager.index.get(session_id)
        return info.user_id if info is not None else None

    def set_env_resolver(self, resolver: EnvResolver | None) -> None:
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
        local = self._session_local_solutions.get(session_id)
        if local is not None:
            return local
        info = self._session_manager.index.get(session_id)
        if info is None or not info.solution_id:
            return None

        session_root = self._session_manager.session_root(session_id)
        snapshot = self._session_manager.blade_meta_dir(session_id) / "session-solution"
        if snapshot.is_dir():
            try:
                solution = self._solution_registry.load_from_session(
                    info.solution_id,
                    session_workspace=session_root,
                    skill_registry=self._skill_registry,
                    relative_path=Path(".blade") / "session-solution",
                )
            except SolutionNotFound:
                logger.warning(
                    "persisted Solution snapshot is invalid for session %s",
                    session_id,
                    exc_info=True,
                )
                return None
            self._session_local_solutions[session_id] = solution
            return solution

        try:
            return self._solution_registry.get(info.solution_id)
        except SolutionNotFound:
            try:
                workspace = self._session_manager.sandbox_workspace_for_session(session_id)
                solution = self._solution_registry.load_from_session(
                    info.solution_id,
                    session_workspace=workspace,
                    skill_registry=self._skill_registry,
                )
            except SolutionNotFound:
                return None
            self._session_local_solutions[session_id] = solution
            return solution

    def _is_registry_allowed(self, session_id: str) -> bool:
        info = self._session_manager.index.get(session_id)
        if not info or not info.solution_id:
            return True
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
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return asyncio.run(self.delete_session_async(session_id))
        raise RuntimeError("请在异步上下文中使用 delete_session_async()")

    async def delete_session_async(self, session_id: str) -> bool:
        self._cleanup_session_state(session_id)
        cleanup_runtime_state = getattr(
            self._execution_runtime,
            "cleanup_runtime_state_async",
            None,
        )
        if callable(cleanup_runtime_state):
            runtime_index = getattr(self, "_session_runtime_index", None)
            binding = runtime_index.get(session_id) if runtime_index is not None else None
            try:
                await cleanup_runtime_state(
                    session_id,
                    ensure_runtime=bool(
                        binding is not None and binding.runtime_type == "daemon"
                    ),
                )
            except Exception:
                logger.warning(
                    "删除 Session 远端 runtime 状态失败，保留残留文件: %s",
                    session_id,
                    exc_info=True,
                )
        await self._execution_runtime.drop_session_async(session_id)
        retain_payload_block = False
        try:
            await self._payload_log_store.block_session(session_id)
            deleted = self._session_manager.delete_session(session_id)
            if deleted:
                self._delete_session_runtime_binding(session_id)
            retain_payload_block = True
            return deleted
        finally:
            if not retain_payload_block:
                await self._payload_log_store.unblock_session(session_id)

    def _cleanup_session_state(self, session_id: str) -> None:
        self._chat_orchestrator.stop(session_id)
        self._release_chat_transient_state(session_id)
        self._active_registry_tokens.pop(session_id, None)
        self._session_local_solutions.pop(session_id, None)
        self._last_auto_titles.pop(session_id, None)
        self._pending_memory_extractions.pop(session_id, None)
        wakeup_task = self._background_wakeup_tasks.pop(session_id, None)
        if wakeup_task is not None and not wakeup_task.done():
            wakeup_task.cancel()
        self._session_event_handlers.pop(session_id, None)
        self._clear_fork_pause_states(session_id)

    def _rollback_session(self, session_id: str) -> None:
        self._cleanup_session_state(session_id)
        self._execution_runtime.drop_session(session_id)
        self._session_manager.delete_session(session_id)
        self._delete_session_runtime_binding(session_id)

    def _delete_session_runtime_binding(self, session_id: str) -> None:
        runtime_index = getattr(self, "_session_runtime_index", None)
        delete = getattr(runtime_index, "delete", None)
        if callable(delete):
            delete(session_id)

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
        self._chat_orchestrator.cleanup_session(session_id)
        self._pending_session_titles.pop(session_id, None)
        self._plan_trackers.pop(session_id, None)
