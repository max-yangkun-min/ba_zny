"""Project file and Git routes for Agent Board."""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel

from blade_agent.host.agent_board.local_git import LocalProjectRepository
from blade_agent.host.agent_board.models import AgentBoardTaskStatus
from blade_agent.host.agent_board.session_git_refs import (
    SessionGitError as LocalGitError,
)

from ..deps import get_agent_board_store, get_current_user_id
from .agent_board import (
    _ensure_local_git_source,
    emit_board_task_changed,
    _is_git_worktree,
    _parse_porcelain_status,
    _resolve_project_file_path,
    _resolve_project_relative_path,
    _resolve_project_root,
    _run_git,
    _to_user_visible_path,
)

router = APIRouter(prefix="/api/agent-board", tags=["agent-board"])


class UpdateProjectFileRequest(BaseModel):
    content: str


class CommitProjectRequest(BaseModel):
    message: str


class StageGitFileRequest(BaseModel):
    path: str


@router.get("/projects/{project_id}/files-raw/{file_path:path}")
async def read_project_file_raw(
    project_id: int,
    file_path: str,
    user_id: str = Depends(get_current_user_id),
):
    _, _user_home, resolved = _resolve_project_file_path(project_id, file_path, user_id)
    if not resolved.exists() or not resolved.is_file():
        raise HTTPException(404, "文件不存在")
    return FileResponse(resolved, filename=resolved.name)


@router.get("/projects/{project_id}/files/{file_path:path}")
async def read_project_file(
    project_id: int,
    file_path: str,
    user_id: str = Depends(get_current_user_id),
):
    _, user_home, resolved = _resolve_project_file_path(project_id, file_path, user_id)
    if not resolved.exists() or not resolved.is_file():
        raise HTTPException(404, "文件不存在")
    try:
        content = resolved.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        raise HTTPException(415, "仅支持 UTF-8 文本文件") from exc
    except OSError as exc:
        raise HTTPException(500, f"读取文件失败: {exc}") from exc
    return {
        "path": _to_user_visible_path(resolved, user_home),
        "name": resolved.name,
        "content": content,
    }


@router.put("/projects/{project_id}/files/{file_path:path}")
async def write_project_file(
    project_id: int,
    file_path: str,
    req: UpdateProjectFileRequest,
    user_id: str = Depends(get_current_user_id),
):
    _, user_home, resolved = _resolve_project_file_path(project_id, file_path, user_id)
    try:
        resolved.parent.mkdir(parents=True, exist_ok=True)
        resolved.write_text(req.content, encoding="utf-8")
    except OSError as exc:
        raise HTTPException(500, f"保存文件失败: {exc}") from exc
    return {
        "path": _to_user_visible_path(resolved, user_home),
        "name": resolved.name,
        "bytes_written": len(req.content.encode("utf-8")),
    }


@router.get("/projects/{project_id}/git/status")
async def get_project_git_status(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project, _, project_root = _resolve_project_root(project_id, user_id)
    if not project_root.exists() or not project_root.is_dir():
        raise HTTPException(404, "项目目录不存在")

    if not await _is_git_worktree(project_root):
        return {
            "is_git": False,
            "has_project_repo": False,
            "project_repo": "",
            "branch": "",
            "remote_url": "",
            "changes": [],
        }

    _, branch, _ = await _run_git(
        project_root, "branch", "--show-current", check=False, timeout=5
    )
    _, remote_url, _ = await _run_git(
        project_root, "remote", "get-url", "origin", check=False, timeout=5
    )
    _, status_output, _ = await _run_git(
        project_root, "status", "--porcelain=v1", timeout=10
    )
    remote_url = remote_url.strip()
    return {
        "is_git": True,
        "has_project_repo": True,
        "project_repo": remote_url,
        "branch": branch or "HEAD",
        "remote_url": remote_url,
        "changes": _parse_porcelain_status(status_output),
    }


@router.post("/projects/{project_id}/git/init")
async def init_project_git(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project, user_home, project_root = _resolve_project_root(project_id, user_id)
    _ensure_local_git_source(project)
    if not project_root.exists() or not project_root.is_dir():
        raise HTTPException(404, "项目目录不存在")
    repository = LocalProjectRepository.for_project(user_home, project_root, project.id)
    try:
        result = await asyncio.to_thread(repository.bootstrap)
    except LocalGitError as exc:
        raise HTTPException(409, str(exc)) from exc
    return {"ok": True, **result}


@router.post("/projects/{project_id}/git/stage")
async def stage_project_changes(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    _, _, project_root = _resolve_project_root(project_id, user_id)
    if not await _is_git_worktree(project_root):
        raise HTTPException(400, "当前项目没有被 Git 管理")
    await _run_git(project_root, "add", "-A", timeout=20)
    return {"ok": True}


@router.post("/projects/{project_id}/git/stage-file")
async def stage_project_file(
    project_id: int,
    req: StageGitFileRequest,
    user_id: str = Depends(get_current_user_id),
):
    _, _, project_root = _resolve_project_root(project_id, user_id)
    if not await _is_git_worktree(project_root):
        raise HTTPException(400, "当前项目没有被 Git 管理")
    _resolve_project_relative_path(project_id, req.path, user_id)
    await _run_git(project_root, "add", "--", req.path, timeout=20)
    return {"ok": True}


@router.get("/projects/{project_id}/git/diff")
async def get_project_git_diff(
    project_id: int,
    path: str = Query(...),
    user_id: str = Depends(get_current_user_id),
):
    """Return diff for a single file. For untracked files, return the full content."""
    _, _, project_root = _resolve_project_root(project_id, user_id)
    if not await _is_git_worktree(project_root):
        raise HTTPException(400, "当前项目没有被 Git 管理")

    _, status_output, _ = await _run_git(
        project_root,
        "status",
        "--porcelain=v1",
        "--",
        path,
        check=False,
        timeout=5,
    )
    is_untracked = status_output.strip().startswith("??")

    if is_untracked:
        file_path = project_root / path
        if not file_path.is_file():
            raise HTTPException(404, "文件不存在")
        try:
            content = file_path.read_text(errors="replace")[:200_000]
        except Exception:
            content = "(无法读取文件内容)"
        return {"type": "new", "content": content}

    _, diff_output, _ = await _run_git(
        project_root,
        "diff",
        "HEAD",
        "--",
        path,
        check=False,
        timeout=10,
    )
    if not diff_output:
        _, diff_output, _ = await _run_git(
            project_root,
            "diff",
            "--cached",
            "--",
            path,
            check=False,
            timeout=10,
        )
    return {"type": "diff", "content": diff_output or "(没有差异)"}


@router.post("/projects/{project_id}/git/commit-push")
async def commit_and_push_project(
    project_id: int,
    req: CommitProjectRequest,
    user_id: str = Depends(get_current_user_id),
):
    project, user_home, project_root = _resolve_project_root(project_id, user_id)
    _ensure_local_git_source(project)
    if not await _is_git_worktree(project_root):
        raise HTTPException(400, "当前项目没有被 Git 管理")
    message = req.message.strip()
    if not message:
        raise HTTPException(422, "提交说明不能为空")

    _, staged_output, _ = await _run_git(
        project_root, "diff", "--cached", "--name-only", timeout=10
    )
    if not staged_output:
        raise HTTPException(400, "没有已暂存的变更，请先添加变更")

    store = get_agent_board_store()
    task = store.create_task(
        project_id,
        title=message,
        description="由网页文件编辑器提交的代码变更",
        status=AgentBoardTaskStatus.RUNNING,
        assignee_type="user",
        assignee_name="网页编辑器",
    )
    repository = LocalProjectRepository.for_project(user_home, project_root, project.id)
    try:
        await asyncio.to_thread(repository.publish_staged_changes, task.id, message)
    except LocalGitError as exc:
        store.delete_task(task.id, project_id)
        raise HTTPException(409, str(exc)) from exc
    updated = store.update_task(task.id, project_id, status=AgentBoardTaskStatus.REVIEW)
    if updated is not None:
        from .agent_board_changes import record_task_revision

        record_task_revision(project, updated)
        await emit_board_task_changed(project_id, updated, "created")
    return {"ok": True, "task_id": task.id, "branch": f"task/{task.id}"}
