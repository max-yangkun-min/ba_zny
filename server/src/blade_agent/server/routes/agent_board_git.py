"""Project file and Git routes for Agent Board."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel

from blade_agent.server.auth import UserDB

from ..deps import get_current_user_id, get_user_db
from .agent_board import (
    _ensure_origin,
    _get_git_password,
    _git_auth_env,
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

    db_repo = getattr(project, "gitea_repo", "").strip()
    if not await _is_git_worktree(project_root):
        return {
            "is_git": False,
            "has_project_repo": bool(db_repo),
            "project_repo": db_repo,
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
    has_project_repo = bool(db_repo) or bool(remote_url)

    return {
        "is_git": True,
        "has_project_repo": has_project_repo,
        "project_repo": db_repo or remote_url,
        "branch": branch or "HEAD",
        "remote_url": remote_url,
        "changes": _parse_porcelain_status(status_output),
    }


@router.post("/projects/{project_id}/git/init")
async def init_project_git(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project, _, project_root = _resolve_project_root(project_id, user_id)
    if not project_root.exists() or not project_root.is_dir():
        raise HTTPException(404, "项目目录不存在")
    if not await _is_git_worktree(project_root):
        await _run_git(project_root, "init", timeout=10)
    repo_url = getattr(project, "gitea_repo", "").strip()
    if repo_url:
        await _ensure_origin(project_root, repo_url)
    return {"ok": True}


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
    user_db: UserDB = Depends(get_user_db),
):
    project, _, project_root = _resolve_project_root(project_id, user_id)
    if not await _is_git_worktree(project_root):
        raise HTTPException(400, "当前项目没有被 Git 管理")
    repo_url = getattr(project, "gitea_repo", "").strip()
    if not repo_url:
        _, remote_url, _ = await _run_git(
            project_root, "remote", "get-url", "origin", check=False, timeout=5
        )
        repo_url = remote_url.strip()
    if not repo_url:
        raise HTTPException(400, "项目没有绑定仓库，不能提交和推送")
    message = req.message.strip()
    if not message:
        raise HTTPException(422, "提交说明不能为空")

    await _ensure_origin(project_root, repo_url)
    _, staged_output, _ = await _run_git(
        project_root, "diff", "--cached", "--name-only", timeout=10
    )
    if not staged_output:
        raise HTTPException(400, "没有已暂存的变更，请先添加变更")

    await _run_git(
        project_root,
        "-c",
        "user.name=git",
        "-c",
        "user.email=git@blade.local",
        "commit",
        "-m",
        message,
        timeout=30,
    )
    env = _git_auth_env(repo_url, _get_git_password(user_id, user_db))
    await _run_git(project_root, "push", "-u", "origin", "HEAD", env=env, timeout=60)
    return {"ok": True}
