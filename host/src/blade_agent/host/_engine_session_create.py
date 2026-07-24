"""Session creation helpers for Engine."""

from __future__ import annotations

import asyncio
import contextlib
import shutil
from collections.abc import Callable
from pathlib import Path
from typing import Any

from sqlalchemy.exc import IntegrityError

from ._engine_helpers import (
    short_session_id,
    sync_session_skills,
    write_session_skill_sources_manifest,
)
from ._engine_primary_skill import ensure_primary_skill_ready
from .sessions import ModeId, TEMPLATES, TemplateId
from .solutions.constants import GENERAL_CHAT_SOLUTION_ID
from .solutions import resolve_for_create, run as run_solution_init, sync_solution_skills

_SESSION_ID_CREATE_RETRIES = 5


class EngineSessionCreateMixin:
    def set_default_model_resolver(
        self,
        resolver: Callable[[str], str | None],
    ) -> None:
        self._default_model_resolver = resolver

    def resolve_default_model(self, user_id: str) -> str | None:
        resolver = getattr(self, "_default_model_resolver", None)
        return resolver(user_id) if callable(resolver) else None

    def create_session(
        self,
        intent: str = "",
        *,
        session_id: str | None = None,
        user_id: str | None = None,
        model: str | None = None,
        enable_thinking: bool | None = None,
        template_id: TemplateId | str | None = None,
        solution_id: str | None = None,
        biz_role_id: str | None = None,
        primary_skill_id: str | None = None,
        memory_enabled: bool = True,
        is_headless: bool = False,
        session_env: dict[str, str] | None = None,
        compaction_ratio: float | None = None,
        disable_tools: tuple[str, ...] | list[str] | None = None,
        workspace_path: str | None = None,
        materialize_workspace: bool = True,
        pre_workspace_hook: Callable[[str, Path], None] | None = None,
        pre_init_hook: Callable[[str, Path], None] | None = None,
        session_solution: Any | None = None,
        defer_solution_init: bool = False,
    ) -> str:
        if solution_id is not None and template_id not in (None, TemplateId.DEFAULT, TemplateId.DEFAULT.value, ""):
            raise ValueError("solution_id and template_id are mutually exclusive")
        # HTTP/SDK callers always provide the authenticated user. A stable
        # local owner keeps direct Engine embedding and unit tests usable.
        user_id = user_id or "-1"
        if model is None or not model.strip():
            model = self.resolve_default_model(user_id)
        template_is_omitted = template_id in (None, "")
        template_id_value = None if solution_id is not None or template_is_omitted else str(template_id)
        # session_solution 是调用方已经加载好的 Solution 实例(例如 solution
        # test session 端点从 source sandbox 加载出来的草稿),优先用它做
        # session-bound lookup,跳过 ``reload_solution_registry()`` 之后
        # 又从 registry 重新 .get 的路径 —— 那个路径会因为 reload 丢掉
        # 草稿而返回 None,导致测试会话刚开起来就 unknown solution_id。
        if session_solution is not None and solution_id is None:
            solution_id = session_solution.id
        if session_solution is not None:
            template = None
            solution = session_solution
        else:
            solution_registry = self.reload_solution_registry()
            resolved_top_level = resolve_for_create(
                solution_id=solution_id,
                template_id=template_id_value,
                solution_ids=solution_registry.ids(),
            )
            if resolved_top_level.kind == "template":
                template = TEMPLATES[TemplateId(resolved_top_level.id)]
            else:
                template = None
            solution = solution_registry.get(resolved_top_level.id) if resolved_top_level.kind == "solution" else None
        resolved_biz_role_id: str | None = None
        if solution is not None:
            resolved_biz_role_id = self._resolve_solution_biz_role(solution, biz_role_id)
        if (
            solution is not None
            and solution.id != GENERAL_CHAT_SOLUTION_ID
            and primary_skill_id is not None
        ):
            raise ValueError("solution_id and primary_skill_id are mutually exclusive")
        # v2 预校验：主 skill 必须在 registry 中存在，不存在立刻抛错而不是
        # 创建半途再回滚（失败时调用方拿到的错误更清晰）。
        if primary_skill_id is not None and not self._skill_registry.has(primary_skill_id):
            raise ValueError(f"Primary skill '{primary_skill_id}' not found in registry")
        created_session_id: str | None = None
        attempts = 1 if session_id is not None else _SESSION_ID_CREATE_RETRIES
        for attempt in range(attempts):
            candidate_session_id = session_id or short_session_id()
            try:
                self._session_manager.create_session(
                    candidate_session_id,
                    intent,
                    user_id=user_id,
                    model=model,
                    enable_thinking=enable_thinking,
                    solution_id=solution.id if solution is not None else None,
                    biz_role_id=resolved_biz_role_id,
                    template_id=template.id.value if template is not None else None,
                    primary_skill_id=primary_skill_id,
                    memory_enabled=memory_enabled,
                    is_headless=is_headless,
                    session_env=session_env,
                    compaction_ratio=compaction_ratio,
                    disable_tools=disable_tools,
                    workspace_path=workspace_path,
                    materialize_workspace=materialize_workspace,
                )
            except IntegrityError as exc:
                # sessions 表除 id 主键外无其它约束，这里的 IntegrityError
                # 只可能是 session_id 撞车——按 dialect 拼消息不可移植，
                # 直接当唯一冲突重试即可。
                if session_id is not None or attempt == attempts - 1:
                    raise RuntimeError("failed to allocate a unique session id") from exc
                continue
            created_session_id = candidate_session_id
            break
        if created_session_id is None:
            raise RuntimeError("failed to create session")
        session_id = created_session_id
        # 草稿 solution 挂到 session-local 字典,后续 _run_chat /
        # _is_registry_allowed / fork 等路径都从 get_session_solution() 优先
        # 读这里,绕过 reload_solution_registry() 把草稿丢掉的问题。
        # 只有调用方显式传 session_solution 才写入,builtin / extra-root
        # 走 registry 那条路,不会被这个 dict 重复覆盖。
        if session_solution is not None:
            self._session_local_solutions[session_id] = session_solution
        session = self._session_manager.index.get(session_id)
        resolve_user_home = getattr(self, "_resolve_user_home_host_path", None)
        if session is not None and callable(resolve_user_home):
            user_home = resolve_user_home(session)
            if user_home is not None and user_id:
                self._session_manager.register_user_home(user_id, user_home)
        try:
            if pre_workspace_hook is not None:
                pre_workspace_hook(
                    session_id,
                    self._session_manager.user_workspace(session_id),
                )
            # 用户文件写入持久 Workspace；Skill 运行副本写入 ~/.blade/runtime，
            # 两者不能再依赖同一个 session_dir 子目录。daemon 项目目录不在
            # Server 文件系统上，只记录路径，不在本机创建同名目录。
            user_workspace = self._session_manager.sandbox_workspace_for_session(
                session_id
            )
            if materialize_workspace:
                user_workspace.mkdir(parents=True, exist_ok=True)
            skill_root = self._session_manager.sandbox_skill_root(session_id)
            skill_manifest_dir = skill_root
            history = self._session_manager.history_store(session_id)
            synced_from_sources: list[str] = []
            if solution is None:
                # 内置 skill 不再复制到会话级；改由建容器时铺设到全局 ~/.agents/skills。
                synced_from_sources = sync_session_skills(skill_root, self._skill_registry)
            write_session_skill_sources_manifest(skill_manifest_dir, synced_from_sources)
            if pre_init_hook is not None:
                pre_init_hook(session_id, user_workspace)
            if solution is not None:
                self._write_session_setup_snapshot(session_id, solution, resolved_biz_role_id)
                sync_solution_skills(
                    target_root=skill_root,
                    solution=solution,
                    skill_registry=self._skill_registry,
                    biz_role_id=resolved_biz_role_id,
                )
                if not defer_solution_init:
                    self._run_solution_init(
                        session_id,
                        solution,
                        resolved_biz_role_id,
                    )
            if template is not None and template.init_session is not None:
                template.init_session(user_workspace)
            if template is not None:
                self._sync_template_skills(skill_root, template.skill_ids)
            if primary_skill_id is not None:
                ensure_primary_skill_ready(
                    session_id=session_id,
                    primary_skill_id=primary_skill_id,
                    user_workspace=user_workspace,
                    session_manager=self._session_manager,
                    skill_registry=self._skill_registry,
                )
            if session_solution is not None:
                self._persist_session_solution(session_id, session_solution)
            solution_initial_mode = (
                solution.effective_initial_mode(resolved_biz_role_id) if solution is not None else None
            )
            default_mode = (
                ModeId(str(solution_initial_mode))
                if solution_initial_mode
                else (template.default_mode if template is not None else ModeId.EXECUTING)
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
            self._rollback_session(session_id)
            raise
        callback = getattr(self, "_session_create_callback", None)
        if callable(callback):
            callback(session_id, user_id)
        return session_id

    def _persist_session_solution(self, session_id: str, solution: Any) -> None:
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

    def _resolve_solution_biz_role(self, solution: Any, biz_role_id: str | None) -> str:
        if biz_role_id:
            try:
                return solution.role(biz_role_id).id
            except KeyError as exc:
                raise ValueError(
                    f"unknown biz_role_id {biz_role_id!r} for solution {solution.id!r}"
                ) from exc
        roles = tuple(getattr(solution, "roles", ()) or ())
        if len(roles) == 1:
            return roles[0].id
        if not roles:
            return "default"
        raise ValueError(
            f"biz_role_id is required for solution {solution.id!r}; "
            f"available roles: {', '.join(role.id for role in roles)}"
        )

    def _write_session_setup_snapshot(
        self,
        session_id: str,
        solution: Any,
        biz_role_id: str | None,
    ) -> None:
        role = solution.role(biz_role_id)
        prompt_path = role.setup_dir / "AGENTS.md.j2"
        self._session_manager.write_session_setup_snapshot(
            session_id,
            {
                "version": 1,
                "solution_id": solution.id,
                "solution_version": solution.version,
                "biz_role_id": role.id,
                "biz_role_name": role.name,
                "biz_role_version": role.version,
                "role_setup_dir": str(role.setup_dir),
                "layout_type": solution.effective_layout_type(role.id),
                "initial_mode": solution.effective_initial_mode(role.id),
                "initial_message": solution.effective_initial_message(role.id),
                "preview": solution.effective_preview(role.id),
                "prompt_source": (
                    prompt_path.read_text(encoding="utf-8") if prompt_path.is_file() else ""
                ),
            },
        )

    async def _run_solution_init_async(
        self,
        session_id: str,
        solution: Any,
        biz_role_id: str | None,
        *,
        stage_solution: bool = True,
    ) -> None:
        role = solution.role(biz_role_id)
        workspace_context = self._workspace_context_for_session(session_id)
        workspace_dir = workspace_context.host_path
        init_script = role.setup_dir / "init" / "run.sh"
        if not init_script.is_file():
            return

        runtime = self._execution_runtime
        staged_solution_dir = (
            self._session_manager.runtime_state_dir(session_id) / "solution"
        )
        runtime_path = getattr(runtime, "runtime_path_for_session", None)
        staged_solution_runtime_dir = (
            runtime_path(session_id, staged_solution_dir)
            if callable(runtime_path)
            else str(staged_solution_dir)
        )
        # 持久 session 下 workspace_dir 是 user 级共享路径，落到 _runtime_for_path
        # 时无法从 path 反推 session_id（会主动 raise）。必须先 activate_session
        # 让 contextvar 提供真实 session_id。
        activate = getattr(runtime, "activate_session", None)
        scope = activate(session_id) if callable(activate) else contextlib.nullcontext()
        with scope:
            await run_solution_init(
                init_script=init_script,
                workspace_dir=workspace_dir,
                solution_dir=solution.source_dir,
                staged_solution_dir=staged_solution_dir,
                staged_solution_runtime_dir=staged_solution_runtime_dir,
                command_runner=runtime,
                cwd=workspace_context.tool_cwd,
                stage_solution=stage_solution,
            )

    async def run_deferred_solution_init(self, session_id: str) -> None:
        solution = self.get_session_solution(session_id)
        session = self._session_manager.index.get(session_id)
        if solution is None or session is None:
            return
        workspace_context = self._workspace_context_for_session(session_id)
        async with self._workspace_leases.hold(
            workspace_context.host_path,
            runtime_binding=workspace_context.lease_binding,
        ):
            await self._run_solution_init_async(
                session_id,
                solution,
                session.biz_role_id,
                stage_solution=False,
            )

    def _run_solution_init(self, session_id: str, solution: Any, biz_role_id: str | None) -> None:
        coro = self._run_solution_init_async(
            session_id,
            solution,
            biz_role_id,
        )

        try:
            asyncio.get_running_loop()
        except RuntimeError:
            asyncio.run(coro)
            return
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
