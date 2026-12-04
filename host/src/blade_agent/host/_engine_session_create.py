"""Session creation helpers for Engine."""

from __future__ import annotations

import asyncio
import contextlib
import json
import shutil
import tempfile
import uuid
from collections.abc import Callable
from contextlib import AbstractContextManager
from pathlib import Path
from typing import Any

from sqlalchemy.exc import IntegrityError

from ._engine_helpers import (
    short_session_id,
    read_session_solution_managed_skills,
    write_session_skill_sources_manifest,
)
from .sessions import ModeId
from .sessions.mcp_sources import eager_mcp_sources
from .solutions import (
    GENERAL_CHAT_SOLUTION_ID,
    BuiltinSolutionRef,
    builtin_solution_skill_generation,
    CreateFromSessionSnapshot,
    CreateWithLatestSolution,
    CreateWithSolutionPackage,
    SessionSolutionIdentity,
    SessionSolutionInput,
    Solution,
    SolutionRef,
    copy_session_skill_snapshot,
    remove_session_managed_skills,
    session_solution_managed_skill_paths,
    run as run_solution_init,
    session_solution_identity_to_dict,
    materialize_solution_skills,
    validate_session_solution_skills,
)
from .solutions.init_runner import _stage_solution as stage_solution_files
from .solutions.session_input import _validate_solution_identity

_SESSION_ID_CREATE_RETRIES = 5
_SANDBOX_VERSION_UNSET = object()


def _sandbox_image_tag(image: object) -> str | None:
    """Return the configured image tag without making session creation depend on Docker."""
    value = str(image or "").strip()
    if not value:
        return None
    tail = value.rsplit("/", 1)[-1]
    if ":" not in tail:
        return None
    return tail.rsplit(":", 1)[-1] or None


class EngineSessionCreateMixin:
    def set_event_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        """Record the server loop that owns sandbox asyncio locks."""
        self._event_loop = loop

    def set_ba_version_resolver(self, resolver: Callable[[], str | None]) -> None:
        self._ba_version_resolver = resolver

    def resolve_ba_version(self) -> str | None:
        resolver = getattr(self, "_ba_version_resolver", None)
        if not callable(resolver):
            return None
        try:
            value = resolver()
        except Exception:
            return None
        if value is None:
            return None
        return str(value).strip() or None

    def set_todo_preference_resolver(self, resolver: Callable[[str], bool]) -> None:
        self._todo_preference_resolver = resolver

    def set_default_model_resolver(
        self,
        resolver: Callable[[str], str | None],
    ) -> None:
        self._default_model_resolver = resolver

    def resolve_default_model(self, user_id: str) -> str | None:
        resolver = getattr(self, "_default_model_resolver", None)
        return resolver(user_id) if callable(resolver) else None

    def set_session_model_resolver(
        self,
        resolver: Callable[[str, str | None], str],
    ) -> None:
        self._session_model_resolver = resolver

    async def resolve_session_model(
        self,
        model: str,
        user_id: str | None,
    ) -> str:
        resolver = getattr(self, "_session_model_resolver", None)
        if not callable(resolver):
            return model
        return await asyncio.to_thread(resolver, model, user_id)

    def create_session(
        self,
        intent: str = "",
        *,
        session_id: str | None = None,
        user_id: str | None = None,
        registry_token: str | None = None,
        model: str | None = None,
        enable_thinking: bool | None = None,
        solution_ref: SolutionRef | None = None,
        solution_id: str | None = None,
        biz_role_id: str | None = None,
        memory_enabled: bool = True,
        is_headless: bool = False,
        session_env: dict[str, str] | None = None,
        compaction_ratio: float | None = None,
        compaction_preference: str = "default",
        disable_tools: tuple[str, ...] | list[str] | None = None,
        mcp_sources: list[dict[str, Any]] | None = None,
        mcp_catalog: dict[str, dict[str, Any]] | None = None,
        skip_confirmations: bool = False,
        workspace_path: str | None = None,
        materialize_workspace: bool = True,
        pre_workspace_hook: Callable[[str, Path], None] | None = None,
        pre_init_hook: Callable[[str, Path], None] | None = None,
        session_solution: Any | None = None,
        solution_input: SessionSolutionInput | None = None,
        defer_solution_init: bool = False,
        sandbox_version: str | None | object = _SANDBOX_VERSION_UNSET,
        chat_group_id: str | None = None,
        scheduled_task: dict[str, Any] | None = None,
        enabled_plugin_ids: tuple[str, ...] = (),
        parent_session_id: str | None = None,
        subagent_name: str | None = None,
        subagent_create_request_id: str | None = None,
        subagent_isolation: str | None = None,
        subagent_readonly: bool = False,
        runtime_kind: str = "sandbox",
    ) -> str:
        legacy_solution_inputs = sum(
            value is not None for value in (solution_ref, solution_id, session_solution)
        )
        if solution_input is not None and legacy_solution_inputs:
            raise ValueError(
                "solution_input 不能与其他 Solution 参数同时使用"
            )
        if solution_ref is not None and solution_id is not None:
            raise ValueError("solution_ref 和 solution_id 不能同时填写")
        eager_ids = {source["id"] for source in eager_mcp_sources(mcp_sources or [])}
        source_ids = {source["id"] for source in (mcp_sources or [])}
        if not eager_ids.issubset(mcp_catalog or {}) or not set(mcp_catalog or {}).issubset(source_ids):
            raise ValueError("创建会话前必须完成 eager MCP 工具发现")
        if user_id and callable(getattr(self, "_todo_preference_resolver", None)):
            if self._todo_preference_resolver(user_id):
                configured = list(disable_tools or ())
                if "__blade_pref:hidden_todo" not in configured:
                    configured.append("__blade_pref:hidden_todo")
                disable_tools = configured
        if session_solution is not None and (
            solution_ref is not None or solution_id is not None
        ):
            raise ValueError(
                "session_solution 不能与 solution_ref 或 solution_id 同时填写"
            )
        if solution_input is None:
            if solution_ref is not None:
                solution_input = CreateWithLatestSolution(solution_ref)
            elif solution_id is not None:
                registry = self.reload_solution_registry()
                from .solutions import solution_ref_from_external_id

                solution_input = CreateWithLatestSolution(
                    solution_ref_from_external_id(
                        solution_id,
                        builtin_names=registry.ids(),
                    )
                )
            elif session_solution is not None:
                source_ref = getattr(session_solution, "ref", None)
                identity = (
                    SessionSolutionIdentity.from_source_ref(source_ref)
                    if source_ref is not None
                    else SessionSolutionIdentity.from_snapshot(session_solution.id)
                )
                solution_input = CreateWithSolutionPackage(
                    solution=session_solution,
                    solution_identity=identity,
                )
        user_id = user_id or "-1"
        if model is None or not model.strip():
            model = self.resolve_default_model(user_id)
        persist_session_solution = isinstance(solution_input, CreateWithSolutionPackage)
        if isinstance(solution_input, CreateFromSessionSnapshot):
            persist_session_solution = not isinstance(
                solution_input.solution_identity.source_ref,
                BuiltinSolutionRef,
            )
        solution_identity: SessionSolutionIdentity | None = None
        if isinstance(
            solution_input, (CreateWithSolutionPackage, CreateFromSessionSnapshot)
        ):
            solution = solution_input.solution
            solution_identity = solution_input.solution_identity
        elif isinstance(solution_input, CreateWithLatestSolution):
            if (
                registry_token is None
                and user_id
                and not isinstance(solution_input.solution_ref, BuiltinSolutionRef)
            ):
                token_resolver = getattr(self, "_solution_import_token_resolver", None)
                if callable(token_resolver):
                    registry_token = token_resolver(user_id)
            solution, is_builtin_solution = self.solution_for_new_session(
                solution_input.solution_ref,
                viewer_token=registry_token,
            )
            solution_identity = SessionSolutionIdentity.from_source_ref(
                solution_input.solution_ref
            )
            persist_session_solution = not is_builtin_solution
        else:
            solution_registry = self.reload_solution_registry()
            solution_name = solution_id or GENERAL_CHAT_SOLUTION_ID
            solution = solution_registry.get(solution_name)
            if solution is None:
                raise ValueError(f"unknown solution_id: {solution_name}")
            if solution is not None:
                source_ref = getattr(solution, "ref", None)
                solution_identity = (
                    SessionSolutionIdentity.from_source_ref(source_ref)
                    if source_ref is not None
                    else SessionSolutionIdentity.from_snapshot(solution.id)
                )
        try:
            resolved_biz_role_id: str | None = None
            if solution is not None:
                resolved_biz_role_id = self._resolve_solution_biz_role(
                    solution, biz_role_id
                )
            if materialize_workspace and user_id:
                self._ensure_user_home(user_id)
        except Exception:
            if solution is not None:
                self.release_staged_solution(solution)
            raise
        created_session_id: str | None = None
        attempts = 1 if session_id is not None else _SESSION_ID_CREATE_RETRIES
        try:
            ba_version = self.resolve_ba_version()
            recorded_sandbox_version = (
                _sandbox_image_tag(getattr(self._config, "sandbox_image", None))
                if sandbox_version is _SANDBOX_VERSION_UNSET
                else sandbox_version
            )
            for attempt in range(attempts):
                candidate_session_id = session_id or short_session_id()
                try:
                    self._session_manager.create_session(
                        candidate_session_id,
                        intent,
                        user_id=user_id,
                        model=model,
                        enable_thinking=enable_thinking,
                        solution_identity=solution_identity,
                        biz_role_id=resolved_biz_role_id,

                        memory_enabled=memory_enabled,
                        is_headless=is_headless,
                        session_env=session_env,
                        compaction_ratio=compaction_ratio,
                        compaction_preference=compaction_preference,
                        disable_tools=disable_tools,
                        workspace_path=workspace_path,
                        materialize_workspace=materialize_workspace,
                        ba_version=ba_version,
                        sandbox_version=(
                            None
                            if recorded_sandbox_version is None
                            else str(recorded_sandbox_version)
                        ),
                        chat_group_id=chat_group_id,
                        scheduled_task=scheduled_task,
                        enabled_plugin_ids=enabled_plugin_ids,
                        parent_session_id=parent_session_id,
                        subagent_name=subagent_name,
                        subagent_create_request_id=subagent_create_request_id,
                        subagent_isolation=subagent_isolation,
                        subagent_readonly=subagent_readonly,
                        runtime_kind=runtime_kind,
                    )
                except IntegrityError as exc:
                    if session_id is not None or attempt == attempts - 1:
                        raise RuntimeError(
                            "无法分配唯一的会话 ID"
                        ) from exc
                    continue
                created_session_id = candidate_session_id
                break
        except Exception:
            if solution is not None:
                self.release_staged_solution(solution)
            raise
        if created_session_id is None:
            raise RuntimeError("创建会话失败")
        session_id = created_session_id
        if persist_session_solution and solution is not None:
            self._session_local_solutions[session_id] = solution
        try:
            if mcp_sources:
                self._session_manager.save_mcp_catalog(session_id, mcp_catalog or {})
                self._session_manager.save_mcp_sources(session_id, mcp_sources)
            if skip_confirmations:
                self._session_manager.save_skip_confirmations(session_id)
            if pre_workspace_hook is not None:
                pre_workspace_hook(
                    session_id,
                    self._session_manager.user_workspace(session_id),
                )
            user_workspace = self._session_manager.sandbox_workspace_for_session(
                session_id
            )
            if materialize_workspace:
                user_workspace.mkdir(parents=True, exist_ok=True)
            skill_root = self._session_manager.sandbox_skill_root(session_id)
            skill_manifest_dir = skill_root
            history = self._session_manager.history_store(session_id)
            if isinstance(solution_input, CreateFromSessionSnapshot):
                copy_session_skill_snapshot(
                    source_root=solution_input.skill_snapshot_root,
                    target_root=skill_root,
                )
                if isinstance(
                    solution_input.solution_identity.source_ref,
                    BuiltinSolutionRef,
                ):
                    self.upgrade_builtin_solution_skill_snapshot(
                        target_root=skill_root,
                        solution=solution_input.solution,
                        biz_role_id=resolved_biz_role_id,
                    )
                validate_session_solution_skills(
                    target_root=skill_root,
                    solution=solution_input.solution,
                    biz_role_id=resolved_biz_role_id,
                )
            else:
                write_session_skill_sources_manifest(skill_manifest_dir)
            if pre_init_hook is not None:
                pre_init_hook(session_id, user_workspace)
            if solution is not None:
                self._write_session_setup_snapshot(
                    session_id,
                    solution,
                    solution_identity,
                    resolved_biz_role_id,
                )
                if not isinstance(solution_input, CreateFromSessionSnapshot):
                    if registry_token is None and (
                        solution.imported_skills
                        or solution.role(resolved_biz_role_id).imported_skills
                    ):
                        token_resolver = getattr(
                            self, "_solution_import_token_resolver", None
                        )
                        if token_resolver is not None:
                            registry_token = token_resolver(user_id)
                    materialize_solution_skills(
                        target_root=skill_root,
                        solution=solution,
                        skill_registry=self._skill_registry,
                        registry_token=registry_token,
                        biz_role_id=resolved_biz_role_id,
                    )
                    write_session_skill_sources_manifest(
                        skill_root,
                        solution_managed_skills=list(
                            session_solution_managed_skill_paths(
                                solution,
                                resolved_biz_role_id,
                            )
                        ),
                        builtin_solution_generation=(
                            builtin_solution_skill_generation(
                                solution, resolved_biz_role_id
                            )
                            if solution_identity is not None
                            and isinstance(
                                solution_identity.source_ref, BuiltinSolutionRef
                            )
                            else None
                        ),
                    )
                if not defer_solution_init:
                    self._run_solution_init(
                        session_id,
                        solution,
                        resolved_biz_role_id,
                    )
            if persist_session_solution and solution is not None:
                self._persist_session_solution(
                    session_id,
                    solution,
                    validate_imported_skills=not isinstance(
                        solution_input, CreateFromSessionSnapshot
                    ),
                )
            solution_initial_mode = (
                solution.effective_initial_mode(resolved_biz_role_id)
                if solution is not None
                else None
            )
            default_mode = (
                ModeId(str(solution_initial_mode))
                if solution_initial_mode
                else ModeId.EXECUTING
            )
            if default_mode != ModeId.EXECUTING:
                history.append(
                    {
                        "kind": "mode_change",
                        "loop_name": "root",
                        "data": {
                            "from": ModeId.EXECUTING,
                            "to": default_mode,
                        },
                    }
                )
        except Exception:
            if solution is not None:
                self.release_staged_solution(solution)
            self._rollback_session(session_id)
            raise
        callback = getattr(self, "_session_create_callback", None)
        if callable(callback):
            callback(session_id, user_id)
        return session_id

    def _persist_session_solution(
        self,
        session_id: str,
        solution: Solution,
        *,
        validate_imported_skills: bool,
    ) -> None:
        """Copy a session-local Solution into server state for restart recovery."""
        source = Path(solution.source_dir)
        target = self._session_manager.blade_meta_dir(session_id) / "session-solution"
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists() or target.is_symlink():
            if target.is_symlink() or target.is_file():
                target.unlink()
            else:
                shutil.rmtree(target)
        shutil.copytree(source, target, symlinks=True)
        rebound_solution = self._solution_registry.load_snapshot(
            solution.id,
            target,
            skill_registry=self._skill_registry,
            solution_ref=solution.ref,
            validate_imported_skills=validate_imported_skills,
        )
        self._session_local_solutions[session_id] = rebound_solution
        self.release_staged_solution(solution)

    def replace_session_solution_snapshot(
        self,
        session_id: str,
        solution: Solution,
        *,
        solution_identity: SessionSolutionIdentity,
        biz_role_id: str | None,
        registry_token: str | None = None,
        preserve_user_skills: bool = False,
        commit_configuration: Callable[[Solution, str], None] | None = None,
        publication_context: Callable[[], AbstractContextManager[Any]] | None = None,
    ) -> None:
        """Replace under the same boundary as configuration and Solution reads."""
        from .sessions.mcp_sources import private_file_lock, write_private_json

        def replace() -> None:
            self._replace_session_solution_snapshot(
                session_id, solution, solution_identity=solution_identity,
                biz_role_id=biz_role_id, registry_token=registry_token,
                preserve_user_skills=preserve_user_skills,
                commit_configuration=commit_configuration,
                publication_context=publication_context,
            )

        def publish() -> None:
            if commit_configuration is not None:
                replace()
                return
            if self._session_manager.index.get(session_id) is None:
                raise ValueError(f"找不到会话 {session_id!r}")
            root = self._session_manager.resource_meta_dir(session_id)
            with private_file_lock(root, "configuration.lock"):
                path = root / "session-configuration.json"
                metadata = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
                generation = metadata.get("publication_generation", 0) + 1
                write_private_json(path, {**metadata, "publication_generation": generation})
                try:
                    replace()
                finally:
                    write_private_json(path, {**metadata, "publication_generation": generation + 1})

        self.run_session_skill_mutation(session_id, publish)

    def _replace_session_solution_snapshot(
        self,
        session_id: str,
        solution: Solution,
        *,
        solution_identity: SessionSolutionIdentity,
        biz_role_id: str | None,
        registry_token: str | None = None,
        preserve_user_skills: bool = False,
        commit_configuration: Callable[[Solution, str], None] | None = None,
        publication_context: Callable[[], AbstractContextManager[Any]] | None = None,
    ) -> None:
        """Atomically replace one session's durable Solution and Skill snapshot."""
        if self._session_manager.index.get(session_id) is None:
            raise ValueError(f"找不到会话 {session_id!r}")
        _validate_solution_identity(solution, solution_identity)
        resolved_biz_role_id = self._resolve_solution_biz_role(
            solution,
            biz_role_id,
        )

        previous_solution = self._read_session_solution(session_id) if preserve_user_skills else None
        is_builtin = isinstance(solution_identity.source_ref, BuiltinSolutionRef)
        solution_target = (
            self._session_manager.blade_meta_dir(session_id) / "session-solution"
        )
        skill_target = self._session_manager.sandbox_skill_root(session_id)
        if preserve_user_skills and (
            skill_target.is_symlink() or (skill_target / ".sources.json").is_symlink()
        ):
            raise ValueError("会话技能目录或来源清单不能是符号链接")
        solution_target.parent.mkdir(parents=True, exist_ok=True)
        skill_target.parent.mkdir(parents=True, exist_ok=True)
        staged_solution = Path(
            tempfile.mkdtemp(
                prefix=".session-solution.new-",
                dir=solution_target.parent,
            )
        )
        staged_skills = Path(
            tempfile.mkdtemp(
                prefix=".session-skills.new-",
                dir=skill_target.parent,
            )
        )
        token = uuid.uuid4().hex
        solution_backup = solution_target.with_name(
            f".{solution_target.name}.{token}.old"
        )
        skill_backup = skill_target.with_name(f".{skill_target.name}.{token}.old")
        setup_path = (
            self._session_manager.blade_meta_dir(session_id) / "session-setup.json"
        )
        previous_setup = setup_path.read_bytes() if setup_path.is_file() else None
        publication_stack = contextlib.ExitStack()
        solution_replaced = False
        skills_replaced = False

        try:
            shutil.copytree(
                Path(solution.source_dir),
                staged_solution,
                dirs_exist_ok=True,
                symlinks=True,
            )
            staged_solution_model = self._solution_registry.load_snapshot(
                solution_identity.solution_id,
                staged_solution,
                skill_registry=self._skill_registry,
                solution_ref=solution_identity.source_ref,
                validate_imported_skills=False,
            )
            if preserve_user_skills and skill_target.exists():
                shutil.copytree(skill_target, staged_skills, dirs_exist_ok=True, symlinks=True)
                old_managed = read_session_solution_managed_skills(skill_target)
                manifest_path = skill_target / ".sources.json"
                manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.is_file() else {}
                if "solution_managed_skills" not in manifest:
                    old_info = self._session_manager.index.get(session_id)
                    if old_info is None:
                        raise ValueError("找不到会话的旧技能信息")
                    if old_info.solution_identity is None:
                        old_managed = set()
                    elif previous_solution is None:
                        raise ValueError("无法从会话方案确定旧技能的管理路径")
                    else:
                        old_managed = set(session_solution_managed_skill_paths(
                            previous_solution, old_info.biz_role_id
                        ))
                remove_session_managed_skills(staged_skills, old_managed)
                for relative in session_solution_managed_skill_paths(staged_solution_model, resolved_biz_role_id):
                    candidate = staged_skills / relative
                    parts = Path(relative).parts
                    if any(staged_skills.joinpath(*parts[:index]).is_symlink() for index in range(1, len(parts))):
                        raise ValueError(f"新方案技能路径包含用户符号链接：{relative}")
                    if candidate.exists() or candidate.is_symlink():
                        raise ValueError(f"新方案技能与用户已有技能冲突：{relative}")
            materialize_solution_skills(
                target_root=staged_skills,
                solution=staged_solution_model,
                skill_registry=self._skill_registry,
                registry_token=registry_token,
                biz_role_id=resolved_biz_role_id,
            )
            validate_session_solution_skills(
                target_root=staged_skills,
                solution=staged_solution_model,
                biz_role_id=resolved_biz_role_id,
            )
            write_session_skill_sources_manifest(
                staged_skills,
                solution_managed_skills=list(session_solution_managed_skill_paths(
                    staged_solution_model, resolved_biz_role_id
                )),
                builtin_solution_generation=(
                    builtin_solution_skill_generation(solution, resolved_biz_role_id)
                    if is_builtin else None
                ),
            )

            if publication_context is not None:
                publication_stack.enter_context(publication_context())
            else:
                from .sessions.mcp_sources import private_file_lock

                publication_stack.enter_context(
                    private_file_lock(solution_target.parent, "configuration.lock")
                )
            if solution_target.exists():
                solution_target.rename(solution_backup)
            if not is_builtin:
                staged_solution.rename(solution_target)
            solution_replaced = True
            if skill_target.exists():
                skill_target.rename(skill_backup)
            staged_skills.rename(skill_target)
            skills_replaced = True

            durable_solution = solution if is_builtin else self._solution_registry.load_snapshot(
                solution_identity.solution_id,
                solution_target,
                skill_registry=self._skill_registry,
                solution_ref=solution_identity.source_ref,
                validate_imported_skills=False,
            )
            self._write_session_setup_snapshot(
                session_id,
                durable_solution,
                solution_identity,
                resolved_biz_role_id,
            )
            if commit_configuration is not None:
                commit_configuration(durable_solution, resolved_biz_role_id)
            else:
                self._session_manager.index.update_solution_binding(
                    session_id,
                    solution_identity=solution_identity,
                    biz_role_id=resolved_biz_role_id,
                )
        except Exception:
            for target, backup, replaced in (
                (skill_target, skill_backup, skills_replaced),
                (solution_target, solution_backup, solution_replaced),
            ):
                if backup.exists():
                    if target.exists():
                        shutil.rmtree(target, ignore_errors=True)
                    backup.rename(target)
                elif replaced and target.exists():
                    shutil.rmtree(target, ignore_errors=True)
            if previous_setup is None:
                with contextlib.suppress(OSError):
                    setup_path.unlink()
            else:
                setup_path.write_bytes(previous_setup)
            raise
        finally:
            publication_stack.close()
            shutil.rmtree(staged_solution, ignore_errors=True)
            shutil.rmtree(staged_skills, ignore_errors=True)

        if is_builtin:
            self._session_local_solutions.pop(session_id, None)
        else:
            self._session_local_solutions[session_id] = durable_solution
        with contextlib.suppress(Exception):
            self._skill_registry.invalidate_session_skills(skill_target)
        shutil.rmtree(solution_backup, ignore_errors=True)
        shutil.rmtree(skill_backup, ignore_errors=True)

    def _resolve_solution_biz_role(self, solution: Any, biz_role_id: str | None) -> str:
        if biz_role_id:
            try:
                return solution.role(biz_role_id).id
            except KeyError as exc:
                raise ValueError(
                    f"Solution {solution.id!r} 中不存在角色 {biz_role_id!r}"
                ) from exc
        roles = tuple(getattr(solution, "roles", ()) or ())
        if len(roles) == 1:
            return roles[0].id
        if not roles:
            return "default"
        raise ValueError(
            f"Solution {solution.id!r} 必须指定 biz_role_id；"
            f"可用角色：{', '.join(role.id for role in roles)}"
        )

    def _write_session_setup_snapshot(
        self,
        session_id: str,
        solution: Any,
        solution_identity: SessionSolutionIdentity | None,
        biz_role_id: str | None,
    ) -> None:
        role = solution.role(biz_role_id)
        prompt_path = role.setup_dir / "AGENTS.md.j2"
        self._session_manager.write_session_setup_snapshot(
            session_id,
            {
                "version": 1,
                "solution_identity": (
                    session_solution_identity_to_dict(solution_identity)
                    if solution_identity is not None
                    else None
                ),
                "solution_version": solution.version,
                "biz_role_id": role.id,
                "biz_role_name": role.name,
                "biz_role_version": role.version,
                "local_skills": list(role.local_skills),
                "imported_skills": list(role.imported_skills),
                "prefill_skills": list(role.prefill_skills),
                "role_setup_dir": str(role.setup_dir),
                "layout_type": solution.effective_layout_type(role.id),
                "initial_mode": solution.effective_initial_mode(role.id),
                "initial_message": solution.effective_initial_message(role.id),
                "preview": solution.effective_preview(role.id),
                "prompt_source": (
                    prompt_path.read_text(encoding="utf-8")
                    if prompt_path.is_file()
                    else ""
                ),
            },
        )

    def _prepare_solution_init(
        self, session_id: str, solution: Any, biz_role_id: str | None
    ) -> dict[str, Any] | None:
        """Resolve init paths and build the session runtime (sync DB/FS work)."""
        role = solution.role(biz_role_id)
        init_script = role.setup_dir / "init" / "run.sh"
        if not init_script.is_file():
            return None
        workspace_context = self._workspace_context_for_session(session_id)
        staged_solution_dir = self._session_manager.runtime_state_dir(session_id) / "solution"
        runtime_path = getattr(self._execution_runtime, "runtime_path_for_session", None)
        return {
            "init_script": init_script,
            "workspace_dir": workspace_context.host_path,
            "solution_dir": solution.source_dir,
            "staged_solution_dir": staged_solution_dir,
            "staged_solution_runtime_dir": (
                runtime_path(session_id, staged_solution_dir)
                if callable(runtime_path)
                else str(staged_solution_dir)
            ),
            "cwd": workspace_context.tool_cwd,
        }

    async def _run_prepared_solution_init(
        self, session_id: str, init_call: dict[str, Any], *, stage_solution: bool
    ) -> None:
        runtime = self._execution_runtime
        activate = getattr(runtime, "activate_session", None)
        scope = activate(session_id) if callable(activate) else contextlib.nullcontext()
        with scope:
            await run_solution_init(
                **init_call,
                command_runner=runtime,
                stage_solution=stage_solution,
            )

    async def _run_solution_init_async(
        self,
        session_id: str,
        solution: Any,
        biz_role_id: str | None,
        *,
        stage_solution: bool = True,
    ) -> None:
        init_call = await asyncio.to_thread(
            self._prepare_solution_init, session_id, solution, biz_role_id
        )
        if init_call is None:
            return
        await self._run_prepared_solution_init(
            session_id, init_call, stage_solution=stage_solution
        )

    async def run_deferred_solution_init(self, session_id: str) -> None:
        solution = await asyncio.to_thread(self.get_session_solution, session_id)
        session = self._session_manager.index.get(session_id)
        if solution is None or session is None:
            return
        workspace_context = await asyncio.to_thread(self._workspace_context_for_session, session_id)
        async with self._workspace_leases.hold_movable(
            workspace_context.host_path,
            runtime_binding=workspace_context.lease_binding,
            shared=await asyncio.to_thread(
                self._session_manager.uses_group_workspace, session_id
            ),
        ):
            await self._run_solution_init_async(
                session_id,
                solution,
                session.biz_role_id,
                stage_solution=False,
            )

    def _run_solution_init(
        self, session_id: str, solution: Any, biz_role_id: str | None
    ) -> None:
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            server_loop = getattr(self, "_event_loop", None)
            if server_loop is not None and server_loop.is_running():
                self._run_solution_init_on_server_loop(
                    server_loop, session_id, solution, biz_role_id
                )
                return
            asyncio.run(self._run_solution_init_async(session_id, solution, biz_role_id))
            return
        coro = self._run_solution_init_async(
            session_id,
            solution,
            biz_role_id,
        )
        import threading

        error: BaseException | None = None

        def _runner() -> None:
            nonlocal error
            try:
                asyncio.run(coro)
            except BaseException as exc:
                error = exc

        thread = threading.Thread(target=_runner, daemon=True)
        thread.start()
        thread.join()
        if error is not None:
            raise error

    def _run_solution_init_on_server_loop(
        self,
        server_loop: asyncio.AbstractEventLoop,
        session_id: str,
        solution: Any,
        biz_role_id: str | None,
    ) -> None:
        # Sandbox lifecycle locks are asyncio primitives shared by every session
        # of a user. Waiting on one from a throwaway asyncio.run() loop binds it
        # to that loop, and later contended use on the server loop then fails
        # with "is bound to a different event loop" until the process restarts.
        # Sync DB/FS work stays on this worker thread; only the sandbox command
        # goes to the server loop, so it neither blocks the loop nor waits for
        # default-pool threads that blocked creators may be holding.
        init_call = self._prepare_solution_init(session_id, solution, biz_role_id)
        if init_call is None:
            return
        stage_solution_files(init_call["solution_dir"], init_call["staged_solution_dir"])
        # The task inherits this thread's contextvars, as asyncio.run() did.
        asyncio.run_coroutine_threadsafe(
            self._run_prepared_solution_init(session_id, init_call, stage_solution=False),
            server_loop,
        ).result()
