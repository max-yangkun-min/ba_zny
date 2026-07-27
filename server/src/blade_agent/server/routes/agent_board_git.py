"""Project file and Git routes for Agent Board."""

from __future__ import annotations

import base64
import shlex
from pathlib import PurePosixPath, PureWindowsPath
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

from ..deps import get_current_user_id
from .agent_board import (
    _get_project_or_404,
    _is_git_worktree,
    _parse_porcelain_status,
    _resolve_project_file_path,
    _resolve_project_relative_path,
    _resolve_project_root,
    _run_git,
    _to_user_visible_path,
)
from ._agent_board_runtime_binding import (
    ProjectRuntime,
    daemon_execute_command,
    daemon_request,
    project_runtime,
)
from ._git_url import display_git_url
from ._session_daemon_files import read_daemon_file

router = APIRouter(prefix="/api/agent-board", tags=["agent-board"])


class UpdateProjectFileRequest(BaseModel):
    content: str


class CommitProjectRequest(BaseModel):
    message: str


class StageGitFileRequest(BaseModel):
    path: str


def _remote_path(
    runtime: ProjectRuntime,
    project_path: str,
    raw_path: str,
) -> tuple[str, str]:
    path_type = (
        PureWindowsPath
        if (runtime.daemon_os or "").lower().startswith("windows")
        else PurePosixPath
    )
    root = path_type(project_path)
    requested = path_type(raw_path)
    if ".." in requested.parts:
        raise HTTPException(403, "路径越界")
    candidate = requested
    if not candidate.is_absolute():
        candidate = root / candidate
    try:
        candidate.relative_to(root)
    except ValueError as exc:
        raise HTTPException(403, "路径越界") from exc
    return str(candidate), candidate.name


def _git_shell_command(runtime: ProjectRuntime, *args: str) -> str:
    if (runtime.daemon_os or "").lower().startswith("windows"):
        quoted = ["'" + arg.replace("'", "''") + "'" for arg in args]
        return "git " + " ".join(quoted)
    return shlex.join(["git", *args])


async def _daemon_git(
    runtime: ProjectRuntime,
    project_path: str,
    *args: str,
    timeout: float = 20,
    check: bool = True,
) -> tuple[int, str]:
    result = await daemon_execute_command(
        runtime,
        command=_git_shell_command(runtime, *args),
        cwd=project_path,
        timeout=timeout,
    )
    code = int(result.get("exit_code", 1)) if isinstance(result, dict) else 1
    output = (
        str(result.get("output") or "").rstrip("\r\n")
        if isinstance(result, dict)
        else ""
    )
    if check and code != 0:
        raise HTTPException(400, output or f"Git 命令失败: {code}")
    return code, output


def _daemon_project(project_id: int, user_id: str):
    project = _get_project_or_404(project_id, user_id)
    runtime = project_runtime(project_id, user_id)
    return project, runtime


@router.get("/projects/{project_id}/dirs/{dir_path:path}")
async def list_project_dir(
    project_id: int,
    dir_path: str,
    user_id: str = Depends(get_current_user_id),
):
    """List a project directory through the runtime bound to that project."""
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        path, _ = _remote_path(runtime, project.workspace_path, dir_path)
        result = await daemon_request(
            runtime,
            "list_dir",
            {"path": path, "root": project.workspace_path},
        )
        items = result if isinstance(result, list) else []
        path_type = (
            PureWindowsPath
            if (runtime.daemon_os or "").lower().startswith("windows")
            else PurePosixPath
        )
        return [
            {
                "name": str(item.get("name") or ""),
                "path": str(path_type(path) / str(item.get("name") or "")),
                "is_dir": bool(item.get("is_dir")),
            }
            for item in items
            if isinstance(item, dict) and str(item.get("name") or "") != ".git"
        ]
    _, user_home, resolved = _resolve_project_file_path(
        project_id, dir_path, user_id
    )
    if not resolved.is_dir():
        return []
    try:
        children = sorted(
            resolved.iterdir(),
            key=lambda item: (not item.is_dir(), item.name.lower()),
        )
    except PermissionError as exc:
        raise HTTPException(403, "无权访问该目录") from exc
    return [
        {
            "name": child.name,
            "path": _to_user_visible_path(child, user_home),
            "is_dir": child.is_dir(),
        }
        for child in children
        if child.name != ".git"
    ]


@router.get("/projects/{project_id}/files-raw/{file_path:path}")
async def read_project_file_raw(
    project_id: int,
    file_path: str,
    user_id: str = Depends(get_current_user_id),
):
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        path, name = _remote_path(runtime, project.workspace_path, file_path)
        content = await read_daemon_file(
            runtime,
            root=project.workspace_path,
            path=path,
        )
        return Response(
            content=content,
            media_type="application/octet-stream",
            headers={
                "Content-Disposition": (
                    f"attachment; filename*=utf-8''{quote(name, safe='')}"
                )
            },
        )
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
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        path, name = _remote_path(runtime, project.workspace_path, file_path)
        raw_content = await read_daemon_file(
            runtime,
            root=project.workspace_path,
            path=path,
        )
        try:
            content = raw_content.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise HTTPException(415, "仅支持 UTF-8 文本文件") from exc
        return {"path": path, "name": name, "content": content}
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
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        path, name = _remote_path(runtime, project.workspace_path, file_path)
        encoded = base64.b64encode(req.content.encode("utf-8")).decode("ascii")
        await daemon_request(
            runtime,
            "write_file",
            {
                "path": path,
                "root": project.workspace_path,
                "content_base64": encoded,
            },
        )
        return {
            "path": path,
            "name": name,
            "bytes_written": len(req.content.encode("utf-8")),
        }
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
    remote_project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        code, _ = await _daemon_git(
            runtime,
            remote_project.workspace_path,
            "rev-parse",
            "--is-inside-work-tree",
            check=False,
            timeout=5,
        )
        if code != 0:
            return {
                "is_git": False,
                "has_project_repo": False,
                "project_repo": "",
                "branch": "",
                "remote_url": "",
                "changes": [],
            }
        _, branch = await _daemon_git(
            runtime,
            remote_project.workspace_path,
            "branch",
            "--show-current",
            check=False,
            timeout=5,
        )
        remote_code, remote_url = await _daemon_git(
            runtime,
            remote_project.workspace_path,
            "remote",
            "get-url",
            "origin",
            check=False,
            timeout=5,
        )
        if remote_code != 0:
            remote_url = ""
        remote_url = remote_url.strip()
        has_project_repo = bool(remote_url)
        display_remote_url = display_git_url(remote_url)
        _, path_prefix = await _daemon_git(
            runtime,
            remote_project.workspace_path,
            "rev-parse",
            "--show-prefix",
            timeout=5,
        )
        _, status_output = await _daemon_git(
            runtime,
            remote_project.workspace_path,
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--",
            ".",
            timeout=10,
        )
        return {
            "is_git": True,
            # daemon 运行环境不支持为会话创建独立 Git Worktree
            "supports_worktree": False,
            "has_project_repo": has_project_repo,
            "project_repo": display_remote_url,
            "branch": branch or "HEAD",
            "remote_url": display_remote_url,
            "changes": _parse_porcelain_status(
                status_output,
                path_prefix=path_prefix,
            ),
        }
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
    _, path_prefix, _ = await _run_git(
        project_root, "rev-parse", "--show-prefix", timeout=5
    )
    _, status_output, _ = await _run_git(
        project_root,
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--",
        ".",
        timeout=10,
    )
    remote_url = remote_url.strip()
    has_project_repo = bool(remote_url)
    display_remote_url = display_git_url(remote_url)
    return {
        "is_git": True,
        "supports_worktree": True,
        "has_project_repo": has_project_repo,
        "project_repo": display_remote_url,
        "branch": branch or "HEAD",
        "remote_url": display_remote_url,
        "changes": _parse_porcelain_status(
            status_output,
            path_prefix=path_prefix,
        ),
    }


@router.post("/projects/{project_id}/git/init")
async def init_project_git(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        code, _output = await _daemon_git(
            runtime,
            project.workspace_path,
            "rev-parse",
            "--is-inside-work-tree",
            check=False,
            timeout=5,
        )
        if code == 0:
            return {"ok": True}
        await _daemon_git(runtime, project.workspace_path, "init")
        return {"ok": True}
    _project, _user_home, project_root = _resolve_project_root(project_id, user_id)
    if not project_root.exists() or not project_root.is_dir():
        raise HTTPException(404, "项目目录不存在")
    if await _is_git_worktree(project_root):
        return {"ok": True}
    await _run_git(project_root, "init", timeout=20)
    return {"ok": True}


@router.post("/projects/{project_id}/git/stage")
async def stage_project_changes(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        await _daemon_git(runtime, project.workspace_path, "add", "-A", "--", ".")
        return {"ok": True}
    _, _, project_root = _resolve_project_root(project_id, user_id)
    if not await _is_git_worktree(project_root):
        raise HTTPException(400, "当前项目没有被 Git 管理")
    await _run_git(project_root, "add", "-A", "--", ".", timeout=20)
    return {"ok": True}


@router.post("/projects/{project_id}/git/stage-file")
async def stage_project_file(
    project_id: int,
    req: StageGitFileRequest,
    user_id: str = Depends(get_current_user_id),
):
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        _remote_path(runtime, project.workspace_path, req.path)
        await _daemon_git(runtime, project.workspace_path, "add", "--", req.path)
        return {"ok": True}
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
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        remote_file, _ = _remote_path(runtime, project.workspace_path, path)
        _, status_output = await _daemon_git(
            runtime,
            project.workspace_path,
            "status",
            "--porcelain=v1",
            "--",
            path,
            check=False,
            timeout=5,
        )
        if status_output.strip().startswith("??"):
            raw_content = await read_daemon_file(
                runtime,
                root=project.workspace_path,
                path=remote_file,
            )
            content = raw_content.decode("utf-8", errors="replace")[:200_000]
            return {"type": "new", "content": content}
        _, diff_output = await _daemon_git(
            runtime,
            project.workspace_path,
            "diff",
            "HEAD",
            "--",
            path,
            check=False,
            timeout=10,
        )
        if not diff_output:
            _, diff_output = await _daemon_git(
                runtime,
                project.workspace_path,
                "diff",
                "--cached",
                "--",
                path,
                check=False,
                timeout=10,
            )
        return {"type": "diff", "content": diff_output or "(没有差异)"}
    _, _, project_root = _resolve_project_root(project_id, user_id)
    if not await _is_git_worktree(project_root):
        raise HTTPException(400, "当前项目没有被 Git 管理")
    _, _, file_path = _resolve_project_relative_path(project_id, path, user_id)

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
    project, runtime = _daemon_project(project_id, user_id)
    message = req.message.strip()
    if not message:
        raise HTTPException(422, "提交说明不能为空")
    if runtime.runtime_type == "daemon":
        _, staged_output = await _daemon_git(
            runtime,
            project.workspace_path,
            "diff",
            "--cached",
            "--name-only",
            "--",
            ".",
            timeout=10,
        )
        if not staged_output:
            raise HTTPException(400, "没有已暂存的变更，请先添加变更")
        _, all_staged_output = await _daemon_git(
            runtime,
            project.workspace_path,
            "diff",
            "--cached",
            "--name-only",
            timeout=10,
        )
        if set(all_staged_output.splitlines()) != set(staged_output.splitlines()):
            raise HTTPException(
                409,
                "同一代码仓库的其他文件夹还有待提交修改，本次不会把它们混入项目提交",
            )
        await _daemon_git(
            runtime, project.workspace_path, "commit", "-m", message, timeout=30
        )
        _, branch = await _daemon_git(
            runtime,
            project.workspace_path,
            "branch",
            "--show-current",
            check=False,
            timeout=5,
        )
        _, head = await _daemon_git(
            runtime,
            project.workspace_path,
            "rev-parse",
            "HEAD",
            timeout=5,
        )
        return {"ok": True, "branch": branch or "HEAD", "head": head}
    _project, _user_home, project_root = _resolve_project_root(project_id, user_id)
    if not await _is_git_worktree(project_root):
        raise HTTPException(400, "当前项目没有被 Git 管理")
    _, staged_output, _ = await _run_git(
        project_root,
        "diff",
        "--cached",
        "--name-only",
        "--",
        ".",
        timeout=10,
    )
    if not staged_output:
        raise HTTPException(400, "没有已暂存的变更，请先添加变更")
    _, all_staged_output, _ = await _run_git(
        project_root, "diff", "--cached", "--name-only", timeout=10
    )
    if set(all_staged_output.splitlines()) != set(staged_output.splitlines()):
        raise HTTPException(
            409,
            "同一代码仓库的其他文件夹还有待提交修改，本次不会把它们混入项目提交",
        )

    await _run_git(project_root, "commit", "-m", message, timeout=30)
    _, branch, _ = await _run_git(
        project_root, "branch", "--show-current", check=False, timeout=5
    )
    _, head, _ = await _run_git(project_root, "rev-parse", "HEAD", timeout=5)
    return {"ok": True, "branch": branch or "HEAD", "head": head}
