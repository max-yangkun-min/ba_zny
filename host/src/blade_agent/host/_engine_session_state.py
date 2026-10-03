"""Session state and solution registry helpers for Engine."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import shutil
import tempfile
import uuid
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

from blade_agent.core.protocols.execution import EnvResolver

from ._engine_helpers import (
    read_builtin_solution_generation,
    read_session_skill_sources_manifest,
    read_session_solution_managed_skills,
    write_session_skill_sources_manifest,
)
from .sessions import SessionInfo
from .solutions import (
    BuiltinSolutionRef,
    builtin_solution_skill_generation,
    CreateFromSessionSnapshot,
    HubSolutionRef,
    Solution,
    SessionSolutionFilter,
    SolutionNotFound,
    SolutionRef,
    SolutionRefError,
    SolutionRegistry,
    CorruptedSessionError,
    remove_session_managed_skills,
    preserved_session_skill_symlinks,
    session_solution_managed_skill_paths,
    solution_ref_from_external_id,
    solution_ref_manifest_id,
    materialize_solution_skills,
    validate_session_solution_skills,
)
from .solutions.manifest import SolutionLoadError

logger = logging.getLogger(__name__)

_BUILTIN_SKILL_UPGRADE_STATE_VERSION = 2
_BUILTIN_SKILL_UPGRADE_REPLACING = "replacing"
_BUILTIN_SKILL_UPGRADE_COMMITTED = "committed"


def _builtin_skill_upgrade_paths(skill_root: Path) -> tuple[Path, Path]:
    return (
        skill_root.with_name(f".{skill_root.name}.builtin-upgrade.json"),
        skill_root.with_name(f".{skill_root.name}.builtin-upgrade-backup"),
    )


def _builtin_setup_backup_path(setup_path: Path) -> Path:
    return setup_path.with_name(f".{setup_path.name}.builtin-upgrade-backup")


def _write_builtin_skill_upgrade_state(
    state_path: Path,
    phase: str,
    *,
    root_existed: bool,
    setup_existed: bool,
) -> None:
    temp_path = state_path.with_name(
        f".{state_path.name}.{uuid.uuid4().hex}.tmp"
    )
    payload = json.dumps(
        {
            "version": _BUILTIN_SKILL_UPGRADE_STATE_VERSION,
            "phase": phase,
            "root_existed": root_existed,
            "setup_existed": setup_existed,
        },
        separators=(",", ":"),
    )
    try:
        with temp_path.open("w", encoding="utf-8") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path, state_path)
    finally:
        with contextlib.suppress(OSError):
            temp_path.unlink()


def _remove_skill_tree(path: Path) -> None:
    if path.is_symlink() or path.is_file():
        path.unlink()
    elif path.is_dir():
        shutil.rmtree(path)


def _restore_setup_backup(
    setup_path: Path,
    setup_backup: Path,
    *,
    setup_existed: bool,
) -> None:
    if setup_existed:
        if setup_backup.is_file():
            setup_path.parent.mkdir(parents=True, exist_ok=True)
            os.replace(setup_backup, setup_path)
        elif not setup_path.is_file():
            raise SolutionLoadError(
                "built-in Skill upgrade cannot recover: setup and backup are missing"
            )
    else:
        with contextlib.suppress(FileNotFoundError):
            setup_path.unlink()
        with contextlib.suppress(FileNotFoundError):
            setup_backup.unlink()


def _recover_builtin_skill_upgrade(skill_root: Path, setup_path: Path) -> None:
    state_path, backup_root = _builtin_skill_upgrade_paths(skill_root)
    setup_backup = _builtin_setup_backup_path(setup_path)
    if not state_path.is_file():
        return
    try:
        state = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError) as exc:
        raise SolutionLoadError(
            f"invalid built-in Skill upgrade state: {state_path}"
        ) from exc
    if (
        not isinstance(state, dict)
        or state.get("version") not in {1, _BUILTIN_SKILL_UPGRADE_STATE_VERSION}
    ):
        raise SolutionLoadError(f"invalid built-in Skill upgrade state: {state_path}")

    version = state["version"]
    root_existed = state.get("root_existed")
    setup_existed = state.get("setup_existed")
    if version == 1:
        root_existed = backup_root.exists() or skill_root.exists()
        setup_existed = setup_backup.is_file()
    elif not isinstance(root_existed, bool) or not isinstance(setup_existed, bool):
        raise SolutionLoadError(f"invalid built-in Skill upgrade state: {state_path}")

    phase = state.get("phase")
    if phase == _BUILTIN_SKILL_UPGRADE_REPLACING:
        if root_existed and (backup_root.exists() or backup_root.is_symlink()):
            _remove_skill_tree(skill_root)
            backup_root.rename(skill_root)
        elif root_existed and not skill_root.exists():
            raise SolutionLoadError(
                "built-in Skill upgrade cannot recover: root and backup are missing"
            )
        elif not root_existed:
            _remove_skill_tree(skill_root)
            _remove_skill_tree(backup_root)
        if version >= 2:
            _restore_setup_backup(
                setup_path,
                setup_backup,
                setup_existed=bool(setup_existed),
            )
    elif phase == _BUILTIN_SKILL_UPGRADE_COMMITTED:
        if skill_root.exists() or skill_root.is_symlink():
            _remove_skill_tree(backup_root)
        elif backup_root.exists() or backup_root.is_symlink():
            backup_root.rename(skill_root)
            if version >= 2:
                _restore_setup_backup(
                    setup_path,
                    setup_backup,
                    setup_existed=bool(setup_existed),
                )
        elif not root_existed:
            if version >= 2:
                _restore_setup_backup(
                    setup_path,
                    setup_backup,
                    setup_existed=bool(setup_existed),
                )
        else:
            raise SolutionLoadError(
                "built-in Skill upgrade cannot recover: root and backup are missing"
            )
    else:
        raise SolutionLoadError(f"invalid built-in Skill upgrade state: {state_path}")
    with contextlib.suppress(FileNotFoundError):
        setup_backup.unlink()
    state_path.unlink()


class EngineSessionStateMixin:
    @property
    def solution_registry(self) -> SolutionRegistry:
        return self._solution_registry

    def solution_for_new_session(
        self,
        solution_ref: SolutionRef | str,
    ) -> tuple[Solution, bool]:
        """解析新会话使用的 Solution；远端方案下载到请求独占的临时目录。"""
        from .solutions.remote_sync import (
            InvalidSolutionRefError,
            RemoteSolutionManifestError,
            download_and_unpack,
            strip_package_path,
        )

        registry = self.reload_solution_registry()
        try:
            ref = (
                solution_ref_from_external_id(
                    solution_ref,
                    builtin_names=registry.ids(),
                )
                if isinstance(solution_ref, str)
                else solution_ref
            )
        except SolutionRefError as exc:
            raise InvalidSolutionRefError(str(exc)) from exc
        if isinstance(ref, BuiltinSolutionRef):
            return registry.get(ref.name), True

        staging_root = Path(tempfile.mkdtemp(prefix="blade-session-solution-"))
        try:
            local_id = download_and_unpack(
                ref,
                user_solutions_root=staging_root,
            )
            solution = registry.load_from_dir(
                staging_root / local_id,
                skill_registry=self._skill_registry,
                solution_ref=ref,
            )
        except SolutionLoadError as exc:
            shutil.rmtree(staging_root, ignore_errors=True)
            raise RemoteSolutionManifestError(
                strip_package_path(str(exc), staging_root),
                registry_id=solution_ref_manifest_id(ref),
                field=exc.field,
                value=exc.value,
                allowed=exc.allowed,
            ) from exc
        except Exception:
            shutil.rmtree(staging_root, ignore_errors=True)
            raise

        lock = getattr(self, "_solution_sync_lock", None)
        if lock is None:
            import threading

            lock = threading.RLock()
            self._solution_sync_lock = lock
        with lock:
            staged = getattr(self, "_staged_solution_roots", None)
            if staged is None:
                staged = {}
                self._staged_solution_roots = staged
            staged[solution.source_dir] = staging_root
        return solution, False

    def load_solution_snapshot(
        self,
        solution_id: str,
        snapshot_dir: Path,
        *,
        registry_id: str | None,
        validate_imported_skills: bool = True,
    ) -> Solution:
        """从归档快照加载会话 Solution，不访问 Hub 或写入全局 Registry。"""
        if registry_id:
            try:
                ref = solution_ref_from_external_id(
                    registry_id,
                    builtin_names=frozenset(),
                )
            except SolutionRefError as exc:
                raise SolutionNotFound(str(exc)) from exc
            if not isinstance(ref, HubSolutionRef):
                raise SolutionNotFound(f"invalid Hub Solution ref: {registry_id!r}")
            return self._solution_registry.load_snapshot(
                solution_ref_manifest_id(ref),
                snapshot_dir,
                skill_registry=self._skill_registry,
                solution_ref=ref,
                validate_imported_skills=validate_imported_skills,
            )
        return self._solution_registry.load_snapshot(
            solution_id,
            snapshot_dir,
            skill_registry=self._skill_registry,
            validate_imported_skills=validate_imported_skills,
        )

    def release_staged_solution(self, solution: Solution) -> None:
        """释放新会话下载的临时方案；内置和显式上传方案不受影响。"""
        lock = getattr(self, "_solution_sync_lock", None)
        staged = getattr(self, "_staged_solution_roots", None)
        if lock is None or staged is None:
            return
        with lock:
            staging_root = staged.pop(solution.source_dir, None)
        if staging_root is not None:
            shutil.rmtree(staging_root, ignore_errors=True)

    def reload_solution_registry(self) -> SolutionRegistry:
        self._solution_registry = SolutionRegistry.scan_builtin(
            skill_registry=self._skill_registry,
        )
        self._solution_registry_generation += 1
        return self._solution_registry

    def set_bound_skill(self, session_id: str, skill_id: str) -> bool:
        """ship-attack v2：首次绑定 skill 的原子写入入口。"""
        from ._engine_bound_skill import set_bound_skill

        return set_bound_skill(self, session_id, skill_id)

    def _maybe_bind_first_skill(self, session_id: str, skill_id: str) -> str | None:
        """供 SkillToolProvider.on_first_skill_use 回调调用的 best-effort 包装。"""
        from ._engine_bound_skill import maybe_bind_first_skill

        return maybe_bind_first_skill(self, session_id, skill_id)

    def _sync_template_skills(
        self, skills_dir: Path, skill_ids: tuple[str, ...]
    ) -> None:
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

    def set_session_env(
        self, session_id: str, session_env: dict[str, str]
    ) -> SessionInfo | None:
        return self._session_manager.update_session_env(session_id, session_env)

    def _resolve_session_user_id(self, session_id: str) -> str | None:
        info = self._session_manager.index.get(session_id)
        return info.user_id if info is not None else None

    def _resolve_user_profile_subject(self, session_id: str) -> str | None:
        if self._user_profile_subject_resolver is None:
            return self._resolve_session_user_id(session_id)
        try:
            return self._user_profile_subject_resolver(session_id)
        except Exception:
            logger.warning(
                "user profile subject resolver failed for session %s",
                session_id,
                exc_info=True,
            )
            return None

    def set_user_profile_subject_resolver(
        self, resolver: Callable[[str], str | None] | None
    ) -> None:
        self._user_profile_subject_resolver = resolver

    def set_env_resolver(self, resolver: EnvResolver | None) -> None:
        self._env_resolver = resolver

    def set_environment_context_resolver(self, resolver: Callable[[str], Sequence[str]] | None) -> None:
        self._environment_context_resolver = resolver

    def set_environment_context_reset(self, reset: Callable[[str], None] | None) -> None:
        self._environment_context_reset = reset

    def set_environment_context_commit(self, commit: Callable[[str], None] | None) -> None:
        self._environment_context_commit = commit

    def reset_environment_context(self, session_id: str) -> None:
        reset = getattr(self, "_environment_context_reset", None)
        if reset is not None:
            reset(session_id)

    def set_session_access_host_resolver(
        self, resolver: Callable[[str], Any | None] | None
    ) -> None:
        self._session_access_host_resolver = resolver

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

    def _resolve_tool_env(
        self, session_id: str, skill_id: str | None
    ) -> dict[str, str]:
        if self._env_resolver is None:
            return {}
        try:
            return self._env_resolver(session_id, skill_id)
        except Exception:
            logger.warning(
                "env resolver failed for session %s", session_id, exc_info=True
            )
            return {}

    def _is_session_memory_enabled(self, session_id: str) -> bool:
        info = self._session_manager.index.get(session_id)
        return bool(info is None or info.memory_enabled)

    def get_session_solution(self, session_id: str) -> Solution | None:
        local = self._session_local_solutions.get(session_id)
        if local is not None:
            return local
        info = self._session_manager.index.get(session_id)
        if info is None or info.solution_identity is None:
            return None

        snapshot = self._session_manager.blade_meta_dir(session_id) / "session-solution"
        if snapshot.is_dir():
            try:
                solution_ref = info.solution_ref
                solution = self._solution_registry.load_snapshot(
                    info.solution_identity.solution_id,
                    snapshot,
                    skill_registry=self._skill_registry,
                    solution_ref=solution_ref,
                    # imported skills 已在建会话时复制到会话自己的固定运行目录；
                    # 重启恢复不能再依赖可变的全局 SkillRegistry。
                    validate_imported_skills=False,
                )
                validate_session_solution_skills(
                    target_root=self._session_manager.sandbox_skill_root(session_id),
                    solution=solution,
                    biz_role_id=info.biz_role_id,
                )
            except (OSError, SolutionNotFound, SolutionLoadError) as exc:
                raise CorruptedSessionError(
                    f"会话 {session_id!r} 的 Solution 快照已损坏：{exc}。"
                    "请从原会话重新导出，或使用 Hub 最新方案创建新会话。"
                ) from exc
            self._session_local_solutions[session_id] = solution
            return solution

        if isinstance(info.solution_ref, BuiltinSolutionRef):
            try:
                solution = self._solution_registry.get(info.solution_ref.name)
                def upgrade_snapshot() -> None:
                    self._ensure_builtin_session_skill_snapshot(
                        session_id,
                        solution,
                        info.biz_role_id,
                    )

                self.run_session_skill_mutation(session_id, upgrade_snapshot)
                return solution
            except (KeyError, OSError, SolutionLoadError, SolutionNotFound) as exc:
                if isinstance(exc, SolutionNotFound):
                    return None
                raise CorruptedSessionError(
                    f"会话 {session_id!r} 的内置 Solution 技能快照已损坏：{exc}。"
                    "请升级 Blade Agent 后重试，或创建新会话。"
                ) from exc
        raise CorruptedSessionError(
            f"会话 {session_id!r} 缺少不可变的 Solution 快照。"
            "请从原会话重新导出，或使用 Hub 最新方案创建新会话。"
        )

    def get_session_solution_snapshot(
        self,
        session_id: str,
    ) -> CreateFromSessionSnapshot | None:
        """Return one complete, validated runtime snapshot for session-derived work."""
        info = self._session_manager.index.get(session_id)
        if info is None:
            raise ValueError(f"Session {session_id!r} not found")
        identity = info.solution_identity
        if identity is None:
            return None
        solution = self.get_session_solution(session_id)
        if solution is None:
            raise CorruptedSessionError(
                f"会话 {session_id!r} 的 Solution 无法恢复。"
                "请从原会话重新导出，或使用 Hub 最新方案创建新会话。"
            )
        skill_snapshot_root = self._session_manager.sandbox_skill_root(session_id)
        try:
            validate_session_solution_skills(
                target_root=skill_snapshot_root,
                solution=solution,
                biz_role_id=info.biz_role_id,
            )
            return CreateFromSessionSnapshot(
                solution=solution,
                solution_identity=identity,
                skill_snapshot_root=skill_snapshot_root,
            )
        except (KeyError, OSError, SolutionLoadError, ValueError) as exc:
            raise CorruptedSessionError(
                f"会话 {session_id!r} 的运行快照不完整：{exc}。"
                "请从原会话重新导出，或使用 Hub 最新方案创建新会话。"
            ) from exc

    def _ensure_builtin_session_skill_snapshot(
        self,
        session_id: str,
        solution: Solution,
        biz_role_id: str | None,
    ) -> None:
        skill_root = self._session_manager.sandbox_skill_root(session_id)
        setup_path = (
            self._session_manager.blade_meta_dir(session_id) / "session-setup.json"
        )
        _recover_builtin_skill_upgrade(skill_root, setup_path)
        if skill_root.is_symlink() or (skill_root / ".sources.json").is_symlink():
            raise SolutionLoadError(
                "cannot upgrade built-in Solution Skill snapshot while preserved "
                "symlink exists: ."
                if skill_root.is_symlink()
                else "cannot upgrade built-in Solution Skill snapshot while "
                "preserved symlink exists: .sources.json"
            )
        generation = builtin_solution_skill_generation(solution, biz_role_id)
        if read_builtin_solution_generation(skill_root) == generation:
            # generation 相同不代表快照就是完整的：改了 role.yaml 的 local_skills
            # 却没有 bump version 时,旧会话的快照会缺技能目录。这时重新同步一次即可
            # 补齐,不要判定为损坏——同步只覆盖 Solution 管辖的路径,重跑是安全的。
            try:
                validate_session_solution_skills(
                    target_root=skill_root,
                    solution=solution,
                    biz_role_id=biz_role_id,
                )
            except SolutionLoadError:
                logger.warning(
                    "built-in Solution Skill snapshot is incomplete at the same "
                    "generation for session %s; re-syncing",
                    session_id,
                )
            else:
                with contextlib.suppress(Exception):
                    self._skill_registry.invalidate_session_skills(skill_root)
                return

        previous_managed = read_session_solution_managed_skills(skill_root)
        preserved_symlinks = preserved_session_skill_symlinks(
            skill_root, previous_managed
        )
        if preserved_symlinks:
            raise SolutionLoadError(
                "cannot upgrade built-in Solution Skill snapshot while preserved "
                f"symlink exists: {', '.join(preserved_symlinks)}"
            )

        skill_root.parent.mkdir(parents=True, exist_ok=True)
        staged_root = Path(
            tempfile.mkdtemp(
                prefix=".builtin-session-skills.new-", dir=skill_root.parent
            )
        )
        state_path, backup_root = _builtin_skill_upgrade_paths(skill_root)
        setup_backup = _builtin_setup_backup_path(setup_path)
        root_existed = skill_root.exists() or skill_root.is_symlink()
        setup_existed = setup_path.is_file()
        try:
            if skill_root.is_dir():
                shutil.copytree(
                    skill_root,
                    staged_root,
                    dirs_exist_ok=True,
                    symlinks=True,
                )
            self.upgrade_builtin_solution_skill_snapshot(
                target_root=staged_root,
                solution=solution,
                biz_role_id=biz_role_id,
                previous_managed=previous_managed,
            )
            _remove_skill_tree(backup_root)
            with contextlib.suppress(FileNotFoundError):
                setup_backup.unlink()
            if setup_existed:
                shutil.copy2(setup_path, setup_backup)
                with setup_backup.open("rb") as handle:
                    os.fsync(handle.fileno())
            _write_builtin_skill_upgrade_state(
                state_path,
                _BUILTIN_SKILL_UPGRADE_REPLACING,
                root_existed=root_existed,
                setup_existed=setup_existed,
            )
            if root_existed:
                skill_root.rename(backup_root)
            staged_root.rename(skill_root)
            info = self._session_manager.index.get(session_id)
            self._write_session_setup_snapshot(
                session_id,
                solution,
                info.solution_identity if info is not None else None,
                biz_role_id,
            )
            _write_builtin_skill_upgrade_state(
                state_path,
                _BUILTIN_SKILL_UPGRADE_COMMITTED,
                root_existed=root_existed,
                setup_existed=setup_existed,
            )
            _recover_builtin_skill_upgrade(skill_root, setup_path)
        except Exception:
            if state_path.is_file():
                try:
                    _recover_builtin_skill_upgrade(skill_root, setup_path)
                except Exception:
                    logger.exception(
                        "failed to roll back built-in Skill upgrade for session %s",
                        session_id,
                    )
            raise
        finally:
            shutil.rmtree(staged_root, ignore_errors=True)
        with contextlib.suppress(Exception):
            self._skill_registry.invalidate_session_skills(skill_root)

    def upgrade_builtin_solution_skill_snapshot(
        self,
        *,
        target_root: Path,
        solution: Solution,
        biz_role_id: str | None,
        previous_managed: set[str] | None = None,
    ) -> None:
        """Bring one built-in Solution Skill tree to the current BA version."""
        synced_from_sources = sorted(read_session_skill_sources_manifest(target_root))
        managed_paths = list(
            session_solution_managed_skill_paths(solution, biz_role_id)
        )
        remove_session_managed_skills(
            target_root,
            previous_managed
            if previous_managed is not None
            else read_session_solution_managed_skills(target_root),
        )
        materialize_solution_skills(
            target_root=target_root,
            solution=solution,
            skill_registry=self._skill_registry,
            biz_role_id=biz_role_id,
        )
        validate_session_solution_skills(
            target_root=target_root,
            solution=solution,
            biz_role_id=biz_role_id,
        )
        write_session_skill_sources_manifest(
            target_root,
            synced_from_sources,
            solution_managed_skills=managed_paths,
            builtin_solution_generation=builtin_solution_skill_generation(
                solution, biz_role_id
            ),
        )

    def _is_registry_allowed(self, session_id: str) -> bool:
        info = self._session_manager.index.get(session_id)
        if not info:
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
        solution_filter: SessionSolutionFilter | None = None,
        chat_group_id: str | None = None,
    ) -> list[SessionInfo]:
        return self._session_manager.index.list(
            user_id=user_id,
            template_id_prefix=template_id_prefix,
            limit=limit,
            offset=offset,
            solution_filter=solution_filter,
            chat_group_id=chat_group_id,
        )

    def count_sessions(
        self,
        *,
        user_id: str | None = None,
        template_id_prefix: str | None = None,
        solution_filter: SessionSolutionFilter | None = None,
        chat_group_id: str | None = None,
    ) -> int:
        return self._session_manager.index.count(
            user_id=user_id,
            template_id_prefix=template_id_prefix,
            solution_filter=solution_filter,
            chat_group_id=chat_group_id,
        )

    def list_console_sessions(
        self,
        *,
        user_id: str | None,
        q: str | None,
        owner_user_ids: set[str] | None,
        run_state: str | None,
        live_session_ids: set[str],
        limit: int,
        offset: int,
    ) -> list[SessionInfo]:
        return self._session_manager.index.list_console(
            user_id=user_id,
            q=q,
            owner_user_ids=owner_user_ids,
            run_state=run_state,
            live_session_ids=live_session_ids,
            limit=limit,
            offset=offset,
        )

    def count_console_sessions(
        self,
        *,
        user_id: str | None,
        q: str | None,
        owner_user_ids: set[str] | None,
        run_state: str | None,
        live_session_ids: set[str],
    ) -> int:
        return self._session_manager.index.count_console(
            user_id=user_id,
            q=q,
            owner_user_ids=owner_user_ids,
            run_state=run_state,
            live_session_ids=live_session_ids,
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
        solution_filter: SessionSolutionFilter | None = None,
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
            solution_filter=solution_filter,
        )

    def search_owned_content(self, *, user_id: str, q: str, limit: int = 50):
        """Query the rebuildable conversation and file search projection."""
        from .sessions.search_index import SessionSearchIndex

        index = SessionSearchIndex(
            self._session_manager.workspace,
            session_index=self._session_manager.index,
            session_manager=self._session_manager,
            session_workspace=self._session_manager.existing_sandbox_workspace_for_session,
        )
        return index.search(user_id=user_id, q=q, limit=limit)

    async def _stop_native_provider_session(self, session_id: str) -> None:
        """删 Session 时结束 daemon 上的原生智能体进程（尽力而为，失败不阻塞删除）。

        native 会话在 daemon 上有一个常驻的 Codex / Claude Code / Pi 子进程和它的
        管道。删除会话只清服务端记录的话，这些进程会一直活到 daemon 重启，反复
        新建删除会把用户本机的资源耗光。
        """
        runtime_index = getattr(self, "_session_runtime_index", None)
        binding = runtime_index.get(session_id) if runtime_index is not None else None
        if binding is None or binding.runtime_type != "native" or not binding.daemon_id:
            return
        registry = getattr(self, "_daemon_registry", None)
        if registry is None:
            return
        try:
            await registry.send_request(
                binding.daemon_id,
                "native_cancel",
                {"session_id": session_id, "runtime_session_id": session_id,
                 "runtime_generation": binding.runtime_generation},
                timeout=5,
            )
        except Exception:
            logger.warning(
                "结束 daemon 上的原生智能体进程失败: session=%s daemon=%s",
                session_id,
                binding.daemon_id,
                exc_info=True,
            )

    def delete_session(self, session_id: str) -> bool:
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return asyncio.run(self.delete_session_async(session_id))
        raise RuntimeError("请在异步上下文中使用 delete_session_async()")

    def _runtime_lifecycle(self):
        from .sessions.runtime_lifecycle import RuntimeLifecycle
        from .sessions.runtime_index import RuntimeLifecycleError

        index = getattr(self, "_session_runtime_index", None)
        if index is None:
            return None

        async def fence(binding, action):
            registry = getattr(self, "_daemon_registry", None)
            if registry is None or not binding.daemon_id:
                raise RuntimeLifecycleError("会话执行环境暂不可用，未完成删除")
            try:
                response = await registry.send_request(binding.daemon_id, "session_runtime_fence", {
                    "runtime_session_id": binding.session_id,
                    "runtime_generation": binding.runtime_generation,
                    "action": action,
                    "timeout_sec": 30,
                }, timeout=35)
            except Exception as exc:
                raise RuntimeLifecycleError("会话执行环境暂不可用，未完成删除") from exc
            if not response.get("ok"):
                raise RuntimeLifecycleError("会话执行环境尚未完成关闭或恢复，未完成删除")

        async def after_restore(binding) -> None:
            if binding.runtime_type != "native":
                return
            invalidate = getattr(self, "_native_pending_request_invalidator", None)
            if callable(invalidate):
                invalidate(binding.session_id, binding.runtime_generation)

        return RuntimeLifecycle(index, fence, after_restore=after_restore)

    async def cleanup_pending_daemon_runtimes(self) -> None:
        lifecycle = self._runtime_lifecycle()
        if lifecycle is not None:
            await lifecycle.cleanup_pending()

    async def delete_session_async(self, session_id: str, *, expected_chat_group_id: str | None = None) -> bool:
        index = getattr(self, "_session_runtime_index", None)
        binding = await asyncio.to_thread(index.get, session_id) if index is not None else None
        if binding is None or binding.runtime_type != "native":
            state = await self.runner.state(session_id)
            if state.running and state.ticket is not None:
                if expected_chat_group_id is not None:
                    raise ValueError("会话正在运行，请结束后删除分组")
                await self.runner.stop(state.ticket)
                await self.runner.observe_end(state.ticket)
        payload = {"expected_chat_group_id": expected_chat_group_id} if expected_chat_group_id is not None else {}
        result = await self.runner.maintain_session(session_id, "delete", payload)
        return bool(result.get("deleted"))

    async def _delete_session_owned(self, session_id: str, *, expected_chat_group_id: str | None = None,
                                    runtime_generation: int | None = None) -> bool:
        # Called only by the authenticated Go operation while its writer lock
        # is held. This method must never submit another history operation.
        runtime_state = await asyncio.to_thread(self._session_manager.runtime_state_dir, session_id)
        group_runtime_state = None
        if expected_chat_group_id is not None:
            runtime_index = getattr(self, "_session_runtime_index", None)
            binding = await asyncio.to_thread(runtime_index.get, session_id) if runtime_index is not None else None
            if binding is not None and binding.runtime_type != "sandbox":
                raise ValueError("共享分组仅支持沙盒会话")
            # Group deletion is sandbox-only. Commit the conditional record delete
            # before touching resources: a moved session must remain untouched.
            group_runtime_state = await asyncio.to_thread(self._session_manager.runtime_state_dir, session_id)
            await asyncio.to_thread(
                self._session_manager.index.delete, session_id,
                expected_chat_group_id=expected_chat_group_id,
            )
        resources = getattr(self, "_resources", None)
        lifecycle = self._runtime_lifecycle()
        binding = None
        deleted = group_runtime_state is not None
        retain_payload_block = False
        try:
            if resources is not None:
                await resources.cancel_session(session_id)
            if lifecycle is not None:
                binding = await lifecycle.close(session_id)
            if binding is None:
                await self._stop_native_provider_session(session_id)
            self._cleanup_session_state(session_id)
            # Daemon files survive until the fenced database deletion commits.
            # Sandbox cleanup keeps the existing local container path.
            if binding is None:
                cleanup = getattr(self._execution_runtime, "cleanup_runtime_state_async", None)
                if callable(cleanup):
                    try:
                        await cleanup(session_id, ensure_runtime=False)
                    except asyncio.CancelledError:
                        raise
                    except Exception:
                        logger.warning("删除 Session runtime 状态失败，保留残留文件: %s", session_id, exc_info=True)
            await self._execution_runtime.drop_session_async(session_id)
            await self._payload_log_store.block_session(session_id)
            async def finish_delete() -> bool:
                nonlocal deleted, retain_payload_block
                if group_runtime_state is not None:
                    await asyncio.to_thread(self._purge_deleted_session_files, session_id, group_runtime_state)
                    deleted = True
                elif binding is not None and binding.runtime_state == "deleted":
                    deleted = True
                elif binding is not None:
                    deleted = await asyncio.to_thread(
                        self._session_manager.index.delete, session_id,
                        runtime_generation=binding.runtime_generation,
                    )
                else:
                    deleted = await asyncio.to_thread(self._session_manager.index.delete, session_id, runtime_generation=runtime_generation)
                if deleted:
                    await asyncio.to_thread(self._purge_deleted_session_files, session_id, runtime_state)
                    if binding is not None:
                        await lifecycle.cleanup(binding)
                    else:
                        self._delete_session_runtime_binding(session_id)
                    if resources is not None:
                        await resources.purge_session_meta(session_id)
                        resources.forget_session(session_id)
                retain_payload_block = True
                return deleted

            pending_delete = asyncio.create_task(finish_delete())
            try:
                return await asyncio.shield(pending_delete)
            except asyncio.CancelledError:
                from .resources.runtime import _drain
                await _drain(pending_delete)
                raise
        except BaseException:
            if binding is not None and not deleted:
                # CAS checks the actual SessionRow before reopening. A commit
                # acknowledged as an error can therefore never revive deletion.
                await lifecycle.restore(binding)
            raise
        finally:
            current = None if lifecycle is None else await asyncio.to_thread(
                lifecycle.index.get_including_closed, session_id,
            )
            if current is not None and current.runtime_state != "active":
                retain_payload_block = True
            if binding is not None:
                existing = await asyncio.to_thread(self._session_manager.index.get, session_id)
                if existing is None:
                    # Also handles a committed deletion whose acknowledgement
                    # was lost before finish_delete could set its local flag.
                    deleted = True
                    retain_payload_block = True
                    if resources is not None:
                        resources.forget_session(session_id)
            if not retain_payload_block:
                await self._payload_log_store.unblock_session(session_id)
            if not deleted and resources is not None:
                if current is None or current.runtime_state == "active":
                    resources.uncancel_session(session_id)

    def _purge_deleted_session_files(self, session_id: str, runtime_state: Path | None) -> None:
        manager = self._session_manager
        manager.invalidate_history_cache(session_id)
        root = manager.session_root(session_id)
        if root.is_symlink():
            raise ValueError("Session state root cannot be a symlink")
        if root.exists():
            for child in root.iterdir():
                if child.name != ".blade":
                    manager._remove_path_best_effort(child, label="session 状态")
            meta = root / ".blade"
            if meta.is_symlink():
                raise ValueError("Session metadata root cannot be a symlink")
            if meta.exists():
                for child in meta.iterdir():
                    if child.name != "history":
                        manager._remove_path_best_effort(child, label="session 状态")
        # Go clears history while retaining the lock file and its parent. A
        # preclaimed delivery therefore cannot create a different lock inode.
        if runtime_state is not None:
            manager._remove_path_best_effort(runtime_state, label="session runtime 状态")
        from .sessions.mcp_sources import private_file_lock
        meta_dir = manager.resource_meta_dir(session_id)
        with private_file_lock(meta_dir.parent, "mcp-lifecycle.lock"):
            manager._remove_path_best_effort(meta_dir, label="会话资源元数据")

    def _cleanup_session_state(self, session_id: str) -> None:
        self._release_chat_transient_state(session_id)
        self._active_registry_tokens.pop(session_id, None)
        self._session_local_solutions.pop(session_id, None)
        self._pending_memory_extractions.pop(session_id, None)
        wakeup_task = self._background_wakeup_tasks.pop(session_id, None)
        if wakeup_task is not None and not wakeup_task.done():
            wakeup_task.cancel()
        self._session_event_handlers.pop(session_id, None)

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

    async def stop(self, session_id: str) -> bool:
        state = await self.runner.state(session_id)
        if not state.running or state.ticket is None:
            return False
        await self.runner.stop(state.ticket)
        return True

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
        self._pending_session_titles.pop(session_id, None)
        self._plan_trackers.pop(session_id, None)
