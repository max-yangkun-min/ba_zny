"""Prepare board workspaces and submit ordinary queued session inputs."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx

from blade_agent.host.agent_board.git_runner import GitRunner, LocalGitRunner, SandboxGitRunner
from blade_agent.host.agent_board.models import AgentBoardProject, AgentBoardTask
from blade_agent.host.agent_board.task_workspace import (
    TaskWorkspace,
    enrich_task_handoff,
    prepare_task_workspace,
    reopen_task_workspace,
    task_workspace_is_registered,
)

from ..deps import get_agent_board_store, get_engine, get_runner_internal_client, get_sandbox_port_pool
from ._agent_board_bootstrap import resolve_bootstrap_model
from ._agent_board_messages import build_task_message
from ._agent_board_projection import emit_board_task_changed
from ._agent_board_runtime_binding import ProjectRuntime, project_runtime, session_runtime
from ._agent_board_workspace import is_sandbox_builtin_workspace

logger = logging.getLogger(__name__)


@asynccontextmanager
async def _task_git(runtime: ProjectRuntime) -> AsyncIterator[GitRunner]:
    """Run the platform's Git commands where the project repository lives.

    容器沙盒里跑是常态：服务端进程不执行用户仓库的内容，路径也和智能体看到的一致。
    无用户沙盒上下文的本地开发调用使用服务端的 GitRunner。
    """
    if (
        (runtime.host_home is None) or (not runtime.user_id)
    ):
        yield LocalGitRunner()
        return
    async with get_engine().user_sandbox_commands(runtime.user_id) as execute:
        yield SandboxGitRunner(execute, user_home=runtime.host_home)


def _resolve_project_root(workspace_path: str, user_home: Path) -> Path:
    if workspace_path == "/root":
        return user_home.resolve()
    if not workspace_path.startswith("/root/"):
        raise RuntimeError("项目工作目录必须位于 /root")
    parts = list(Path(workspace_path.removeprefix("/root/")).parts)
    if not parts or any(part in {"", ".."} for part in parts):
        raise RuntimeError("项目工作目录越界")
    direct = user_home / parts[0]
    alias = user_home / f"x{parts[0]}"
    root = direct if direct.exists() or not alias.exists() else alias
    resolved = root.joinpath(*parts[1:]).resolve()
    if not resolved.is_relative_to(user_home.resolve()):
        raise RuntimeError("项目工作目录越界")
    return resolved


def _validate_sandbox_project_workspace(
    workspace_path: str,
    runtime: ProjectRuntime,
) -> None:
    """Reject legacy project records that point at the read-only builtin mount."""
    if (not workspace_path) or (runtime.host_home is None):
        return
    candidate = _resolve_project_root(workspace_path, runtime.host_home)
    if is_sandbox_builtin_workspace(candidate, runtime.host_home):
        raise RuntimeError("项目工作目录不能位于内置技能目录中")


async def align_container_with_owner(project: AgentBoardProject) -> AgentBoardProject:
    """Re-derive a container's workspace from the conversation that owns it.

    A container has no workspace of its own — it borrows the conversation's,
    and that conversation can ``cd``. Deriving it here rather than trusting
    whatever the last read wrote means it is right no matter how the caller got
    to this board: through the session endpoint, or with a remembered
    ``--project-id``. Software-factory projects own their directory and are
    returned untouched.
    """
    owner_session_id = (project.owner_session_id or "").strip()
    if not owner_session_id:
        return project
    engine = get_engine()
    if engine.session_manager.index.get(owner_session_id) is None:
        raise RuntimeError("任务所属的对话已删除")
    await session_runtime(owner_session_id, project.user_id)
    return await asyncio.to_thread(
        get_agent_board_store().get_or_create_session_container,
        owner_session_id,
        user_id=project.user_id,
        name=project.name,
        workspace_path=engine.session_manager.workspace_display_path(
            owner_session_id
        ),
    )


async def dispatch_task(
    task: AgentBoardTask,
    project: AgentBoardProject,
    *,
    actor: str,
    instruction: str = "",
) -> AgentBoardTask:
    store = get_agent_board_store()
    engine = get_engine()
    project = await align_container_with_owner(project)
    runtime = await project_runtime(project.id, project.user_id)
    if runtime.host_home is None:
        raise RuntimeError("任务运行环境缺少用户目录")
    _validate_sandbox_project_workspace(project.workspace_path, runtime)
    sid = task.session_id
    if sid:
        if await asyncio.to_thread(engine.session_manager.index.get, sid) is None:
            raise RuntimeError("历史会话不可用")
        workspace = TaskWorkspace.from_json(task.execution_json)
        if workspace.mode == "git_worktree" and not await asyncio.to_thread(
            task_workspace_is_registered, workspace, user_home=runtime.host_home,
        ):
            async with _task_git(runtime) as git:
                workspace = await reopen_task_workspace(workspace, git=git, user_home=runtime.host_home)
        elif not workspace.workspace_path:
            workspace = TaskWorkspace("shared_workspace", project.workspace_path, "", project.workspace_path)
    else:
        async with _task_git(runtime) as git:
            workspace = await prepare_task_workspace(
                git=git, user_home=runtime.host_home,
                project_workspace=_resolve_project_root(project.workspace_path, runtime.host_home),
                visible_project_workspace=project.workspace_path,
                project_id=project.id, task_id=task.id,
            )
        source_id = task.origin_session_id or project.owner_session_id

        def set_session_origin(session_id: str, _workspace: Path) -> None:
            index = engine.session_manager.index
            source = index.get(source_id) if source_id else None
            initiator = source.initiator if source else ("unknown" if source_id else "ui")
            index.record_initiator(session_id, initiator)
            get_sandbox_port_pool().ensure_user_block(project.user_id)

        sid = await asyncio.to_thread(
            engine.create_session,
            intent=f"看板任务 - {task.title}", user_id=project.user_id,
            solution_id=task.solution_id or None, biz_role_id=task.biz_role_id or None,
            model=resolve_bootstrap_model(project.user_id), pre_init_hook=set_session_origin,
            workspace_path=workspace.workspace_path, materialize_workspace=True,
            defer_solution_init=True,
        )
        if not await asyncio.to_thread(store.bind_prepared_task, task, sid, workspace.to_json()):
            await engine.delete_session_async(sid)
            if workspace.mode == "git_worktree":
                async with _task_git(runtime) as git:
                    root = _resolve_project_root(workspace.worktree_root, runtime.host_home)
                    await git.run(_resolve_project_root(workspace.repo_root, runtime.host_home),
                                  "worktree", "remove", "--", git.path(root), check=False)
            raise RuntimeError("任务状态已变化，请刷新看板")
    if task.active_run_id is None:
        await engine.run_deferred_solution_init(sid)

    try:
        await get_runner_internal_client().request("board-dispatch", {
            "task_id": task.id, "project_id": project.id, "previous_run_id": task.active_run_id,
            "actor": actor, "session_id": sid, "workspace": json.loads(workspace.to_json()),
            "instruction": instruction, "message": build_task_message(project, task, instruction or None),
        })
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 409:
            raise RuntimeError(exc.response.text.strip()) from exc
        raise
    current = await asyncio.to_thread(store.get_task, task.id, project.id)
    if current is None:
        raise RuntimeError("看板任务不存在")
    return current


async def stop_task_run(task: AgentBoardTask) -> AgentBoardTask:
    if not task.session_id:
        return task
    await get_runner_internal_client().request("board-stop", {"session_id": task.session_id})
    return await asyncio.to_thread(get_agent_board_store().get_task, task.id, task.project_id) or task


async def refresh_board_task(session_id: str, ended: bool) -> dict[str, Any]:
    store = get_agent_board_store()
    task = await asyncio.to_thread(store.get_task_by_session, session_id)
    if task is None:
        return {}
    if ended and task.status.value == "ended":
        try:
            workspace = await _inspect_worktree(task)
            if workspace is not None:
                task = await asyncio.to_thread(store.save_task_workspace, task, workspace.to_json()) or task
        except (OSError, RuntimeError, ValueError):
            logger.warning("could not inspect board worktree: task=%s", task.id, exc_info=True)
    await emit_board_task_changed(task.project_id, task, "updated")
    return {}


async def _inspect_worktree(task: AgentBoardTask) -> TaskWorkspace | None:
    workspace = TaskWorkspace.from_json(task.execution_json)
    if workspace.mode != "git_worktree" or not task.session_id:
        return None
    store = get_agent_board_store()
    project = await asyncio.to_thread(store.get, task.project_id)
    if project is None:
        raise RuntimeError("项目不存在")
    runtime = await project_runtime(project.id, project.user_id)
    async with _task_git(runtime) as git:
        return await enrich_task_handoff(workspace, git=git, user_home=runtime.host_home)


async def guarded_board_cleanup(payload: dict[str, Any]) -> dict[str, Any]:
    store = get_agent_board_store()
    task = await asyncio.to_thread(store.get_task, payload["task_id"], payload["project_id"])
    if (
        task is None or task.session_id != payload["session_id"]
        or task.active_run_id != payload.get("previous_run_id")
    ):
        raise RuntimeError("任务执行已变更，请刷新后重试")
    workspace = TaskWorkspace.from_json(task.execution_json)
    if workspace.mode != "git_worktree" or not workspace.worktree_root:
        return {"removed": True}
    if not workspace.worktree_root.startswith(f"/root/.blade/worktrees/{task.project_id}/"):
        raise RuntimeError("任务工作区路径已变更")
    project = await asyncio.to_thread(store.get, task.project_id)
    runtime = await project_runtime(task.project_id, project.user_id)
    if runtime.host_home is None:
        return {"removed": False, "workspace_path": workspace.worktree_root}
    home = runtime.host_home.resolve()
    relative = Path(workspace.worktree_root.removeprefix("/root/"))
    worktree = home / relative
    if len(relative.parts) != 4 or worktree.resolve() != worktree:
        raise RuntimeError("任务工作区路径已变更")
    repo = _resolve_project_root(workspace.repo_root, home)
    retained = {"removed": False, "workspace_path": workspace.worktree_root}
    try:
        async with _task_git(runtime) as git:
            entries = await git.run(repo, "worktree", "list", "--porcelain")
            path = git.path(worktree)
            if f"worktree {path}" not in entries.splitlines():
                return retained if worktree.exists() else {"removed": True}
            dirty = await git.run(worktree, "status", "--porcelain", "--untracked-files=all")
            if dirty and not payload.get("confirm_dirty"):
                return retained
            options = ("--force",) if payload.get("confirm_dirty") else ()
            await git.run(repo, "worktree", "remove", *options, "--", path)
    except (OSError, RuntimeError):
        return retained
    return {"removed": True}


async def cleanup_board_workspace(task: AgentBoardTask, *, confirm_dirty: bool = False) -> dict[str, Any]:
    workspace = TaskWorkspace.from_json(task.execution_json)
    if not task.session_id or await asyncio.to_thread(
        get_engine().session_manager.index.get, task.session_id,
    ) is None:
        return {"removed": workspace.mode != "git_worktree" or not workspace.worktree_root, "workspace_path": workspace.worktree_root}
    try:
        return await get_runner_internal_client().request("board-cleanup", {
            "task_id": task.id, "project_id": task.project_id, "session_id": task.session_id,
            "previous_run_id": task.active_run_id, "confirm_dirty": confirm_dirty,
        }, timeout=None)
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 409:
            raise RuntimeError("任务会话仍有执行、排队消息或后台命令，请结束后重试") from exc
        raise


async def stop_container_board_work(container_id: int) -> tuple[int, int]:
    tasks = await asyncio.to_thread(get_agent_board_store().list_tasks, container_id)
    stopped = failed = 0
    for task in tasks:
        try:
            if task.session_id:
                await stop_task_run(task)
                # The shared guard verifies the session is idle after the stop.
                await get_runner_internal_client().request("board-cleanup", {
                    "task_id": task.id, "project_id": task.project_id, "session_id": task.session_id,
                    "previous_run_id": task.active_run_id, "check_only": True,
                })
                stopped += 1
        except Exception:
            failed += 1
    return stopped, failed
