"""Routes for software factory v2."""

from __future__ import annotations

import asyncio
import base64
import logging
import os
import re
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from blade_agent.host._engine_runtime import _resolve_user_home_host_path
from blade_agent.server.auth import UserDB

from ..deps import get_current_user_id, get_engine, get_factory_v2_store, get_publish_service, get_user_db

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/factory-v2", tags=["factory-v2"])


# ── helpers ─────────────────────────────────────────────────────────────────


class _UserIdHolder:
    """Lightweight object to pass user_id to _resolve_user_home_host_path."""

    __slots__ = ("user_id",)

    def __init__(self, user_id: str) -> None:
        self.user_id = user_id


def _resolve_user_home(user_id: str) -> Path:
    """Resolve user home host path — try Blade OS first, fallback to local workspace."""
    home = _resolve_user_home_host_path(_UserIdHolder(user_id))
    if home is not None:
        return home
    # 本地开发环境没有 Blade OS，和 _engine_runtime.py 一样 fallback 到 local_user_home
    engine = get_engine()
    local_home = engine.session_manager.local_user_home(user_id)
    local_home.mkdir(parents=True, exist_ok=True)
    return local_home


def _get_user_home_or_raise(user_id: str) -> Path:
    return _resolve_user_home(user_id)


def _to_user_visible_path(host_path: Path, user_home: Path) -> str:
    """Convert a host path back to /root/... for the frontend."""
    try:
        rel = host_path.resolve().relative_to(user_home.resolve())
    except ValueError:
        return str(host_path)
    parts = list(rel.parts)
    if parts and parts[0].startswith("x"):
        alias = parts[0][1:]
        if alias and not (user_home / alias).exists():
            parts[0] = alias
    return "/root" if not parts else f"/root/{'/'.join(parts)}"


def _resolve_visible_root(user_home: Path, root_name: str) -> Path:
    """Resolve the first visible /root segment to a real host directory."""
    direct = user_home / root_name
    alias = user_home / f"x{root_name}"
    if direct.exists() or not alias.exists():
        return direct
    return alias


def _root_visible_parts(dir_path: str) -> list[str]:
    if dir_path == "/root":
        return []
    if not dir_path.startswith("/root/"):
        raise HTTPException(400, "路径必须以 /root 开头")
    rel = Path(dir_path[len("/root/"):])
    parts = list(rel.parts)
    if any(part in ("..", "") for part in parts):
        raise HTTPException(403, "路径越界")
    return parts


def _resolve_dir_path(dir_path: str, user_home: Path) -> Path:
    """Map /root/... to user_home/..., reject anything else."""
    parts = _root_visible_parts(dir_path)
    if not parts:
        return user_home
    resolved = _resolve_visible_root(user_home, parts[0]).joinpath(*parts[1:]).resolve()
    if not resolved.is_relative_to(user_home.resolve()):
        raise HTTPException(403, "路径越界")
    return resolved


def _get_project_or_404(project_id: int, user_id: str):
    store = get_factory_v2_store()
    project = store.get_for_user(project_id, user_id)
    if not project:
        raise HTTPException(404, "项目不存在")
    return project


def _resolve_project_root(project_id: int, user_id: str) -> tuple[object, Path, Path]:
    project = _get_project_or_404(project_id, user_id)
    user_home = _get_user_home_or_raise(user_id)
    project_root = _resolve_dir_path(project.dir_path, user_home).resolve()
    return project, user_home, project_root


def _resolve_project_file_path(project_id: int, file_path: str, user_id: str) -> tuple[object, Path, Path]:
    project, user_home, project_root = _resolve_project_root(project_id, user_id)
    resolved = _resolve_dir_path(file_path, user_home).resolve()
    if resolved != project_root and project_root not in resolved.parents:
        raise HTTPException(403, "路径越界")
    return project, user_home, resolved


def _resolve_project_relative_path(project_id: int, relative_path: str, user_id: str) -> tuple[object, Path, Path]:
    project, user_home, project_root = _resolve_project_root(project_id, user_id)
    rel = Path(relative_path)
    if rel.is_absolute() or any(part in ("..", "") for part in rel.parts):
        raise HTTPException(403, "路径越界")
    resolved = (project_root / rel).resolve()
    if resolved != project_root and project_root not in resolved.parents:
        raise HTTPException(403, "路径越界")
    return project, user_home, resolved


async def _run_git(
    project_root: Path,
    *args: str,
    env: dict[str, str] | None = None,
    timeout: float = 20,
    check: bool = True,
) -> tuple[int, str, str]:
    try:
        proc = await asyncio.create_subprocess_exec(
            "git",
            *args,
            cwd=project_root,
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except FileNotFoundError as exc:
        raise HTTPException(500, "系统未安装 git 命令") from exc
    try:
        stdout_bytes, stderr_bytes = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError as exc:
        proc.kill()
        await proc.communicate()
        raise HTTPException(504, "Git 操作超时") from exc

    stdout = stdout_bytes.decode(errors="replace").strip()
    stderr = stderr_bytes.decode(errors="replace").strip()
    if check and proc.returncode != 0:
        raise HTTPException(400, stderr or stdout or f"Git 命令失败: {proc.returncode}")
    assert proc.returncode is not None  # always set after communicate()
    return proc.returncode, stdout, stderr


async def _is_git_worktree(project_root: Path) -> bool:
    """Check whether the project root itself contains a `.git` entry."""
    git_path = project_root / ".git"
    return git_path.exists()


def _parse_porcelain_status(output: str) -> list[dict[str, str]]:
    changes: list[dict[str, str]] = []
    for line in output.splitlines():
        if not line:
            continue
        xy = line[:2]
        raw_path = line[3:] if len(line) > 3 else ""
        if " -> " in raw_path:
            raw_path = raw_path.split(" -> ", 1)[1]
        staged = xy[0] != " " and xy[0] != "?"
        worktree = xy[1] != " "
        status = "untracked" if xy == "??" else "staged" if staged and not worktree else "modified"
        changes.append(
            {
                "path": raw_path,
                "index_status": xy[0],
                "worktree_status": xy[1],
                "status": status,
            }
        )
    return changes


async def _ensure_origin(project_root: Path, repo_url: str) -> None:
    code, _, _ = await _run_git(project_root, "remote", "get-url", "origin", check=False, timeout=5)
    if code == 0:
        await _run_git(project_root, "remote", "set-url", "origin", repo_url, timeout=5)
    else:
        await _run_git(project_root, "remote", "add", "origin", repo_url, timeout=5)


def _git_auth_env(repo_url: str, git_password: str) -> dict[str, str]:
    parsed = urlparse(repo_url)
    if parsed.scheme not in {"http", "https"}:
        raise HTTPException(400, "当前只支持 HTTP(S) 仓库使用 GIT_PASSWORD 推送")
    token = base64.b64encode(f"git:{git_password}".encode()).decode()
    env = os.environ.copy()
    env["GIT_CONFIG_COUNT"] = "1"
    env["GIT_CONFIG_KEY_0"] = "http.extraHeader"
    env["GIT_CONFIG_VALUE_0"] = f"Authorization: Basic {token}"
    return env


def _get_git_password(user_id: str, user_db: UserDB) -> str:
    user_env = user_db.get_env_bucket(user_id, "global")
    password = user_env.get("GIT_PASSWORD") or os.environ.get("GIT_PASSWORD") or ""
    if not password:
        raise HTTPException(400, "缺少 GIT_PASSWORD，无法推送到项目仓库")
    return password


# ── directory browsing ──────────────────────────────────────────────────────


@router.get("/ls/{dir_path:path}")
async def list_dir(
    dir_path: str,
    user_id: str = Depends(get_current_user_id),
):
    """List directories (and files) under a path on the user's cloud PC."""
    user_home = _get_user_home_or_raise(user_id)
    resolved = _resolve_dir_path(dir_path, user_home)
    if not resolved.exists() or not resolved.is_dir():
        return []
    entries = []
    try:
        for child in sorted(resolved.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower())):
            entries.append(
                {
                    "name": child.name,
                    "path": _to_user_visible_path(child, user_home),
                    "is_dir": child.is_dir(),
                }
            )
    except PermissionError:
        raise HTTPException(403, "无权访问该目录")
    return entries


@router.get("/check-path")
async def check_path(
    path: str = Query(...),
    user_id: str = Depends(get_current_user_id),
):
    """Check if a path already exists."""
    user_home = _get_user_home_or_raise(user_id)
    resolved = _resolve_dir_path(path, user_home)
    return {"exists": resolved.exists(), "is_dir": resolved.is_dir() if resolved.exists() else False}


# ── repo validation ─────────────────────────────────────────────────────────

# git@host:org/repo.git  or  ssh://git@host/org/repo.git
_SSH_PATTERN = re.compile(
    r"^(?:ssh://)?(?:[^@]+@)?([^:/]+)[:/](.+?)(?:\.git)?$"
)
# http(s)://host/org/repo.git
_HTTP_PATTERN = re.compile(
    r"^https?://([^/]+)/(.+?)(?:\.git)?$"
)


def _parse_repo_url(url: str) -> tuple[str, str, str]:
    """Return (protocol, host, repo_path). Raises ValueError on unrecognised format."""
    url = url.strip()
    if url.startswith("http://") or url.startswith("https://"):
        m = _HTTP_PATTERN.match(url)
        if not m:
            raise ValueError("无法解析 HTTP 仓库地址")
        return ("http", m.group(1), m.group(2))
    m = _SSH_PATTERN.match(url)
    if m:
        return ("ssh", m.group(1), m.group(2))
    raise ValueError("无法识别的仓库地址格式，请使用 HTTP 或 SSH 地址")


async def _check_http_repo(url: str) -> tuple[bool, str]:
    """HEAD / GET the repo info/refs endpoint to verify HTTP(S) accessibility."""
    base = url.rstrip("/")
    if base.endswith(".git"):
        info_url = f"{base}/info/refs?service=git-upload-pack"
    else:
        info_url = f"{base}.git/info/refs?service=git-upload-pack"
    try:
        proc = await asyncio.create_subprocess_exec(
            "curl", "-fsSL", "-o", "/dev/null", "-w", "%{http_code}",
            "--max-time", "8", info_url,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, _ = await proc.communicate()
        code = stdout.decode().strip()
        if code.startswith("2") or code == "301" or code == "302":
            return (True, "")
        return (False, f"HTTP {code} — 仓库不可访问")
    except Exception as exc:
        return (False, f"网络错误: {exc}")


async def _check_ssh_repo(host: str, repo_path: str) -> tuple[bool, str]:
    """Run `ssh -T git@host` to verify SSH connectivity (ignoring auth exit code)."""
    try:
        proc = await asyncio.create_subprocess_exec(
            "ssh", "-T", "-o", "StrictHostKeyChecking=accept-new",
            "-o", "ConnectTimeout=5", f"git@{host}",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        _, stderr_bytes = await asyncio.wait_for(proc.communicate(), timeout=10)
        stderr_text = stderr_bytes.decode(errors="replace").strip()
        # Gitea/GitHub/GitLab all return exit 1 with a welcome message on successful SSH
        if proc.returncode in (0, 1) and stderr_text:
            return (True, "")
        if proc.returncode == 255:
            return (False, f"SSH 连接失败: {stderr_text or 'Connection refused'}")
        return (False, f"SSH 退出码 {proc.returncode}: {stderr_text}")
    except asyncio.TimeoutError:
        return (False, "SSH 连接超时")
    except FileNotFoundError:
        return (False, "系统未安装 ssh 命令")
    except Exception as exc:
        return (False, f"SSH 错误: {exc}")


class ValidateRepoRequest(BaseModel):
    repo_url: str


@router.post("/validate-repo")
async def validate_repo(
    req: ValidateRepoRequest,
    user_id: str = Depends(get_current_user_id),
):
    """Validate that a git repo URL is reachable."""
    try:
        protocol, host, repo_path = _parse_repo_url(req.repo_url)
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}

    if protocol == "http":
        ok, err = await _check_http_repo(req.repo_url.strip())
    else:
        ok, err = await _check_ssh_repo(host, repo_path)

    return {"ok": ok, "error": err, "repo_name": repo_path.split("/")[-1]}


# ── project CRUD ────────────────────────────────────────────────────────────


class CreateProjectRequest(BaseModel):
    name: str
    description: str = ""
    dir_path: str  # e.g. /root/projects/my-app
    create_mode: str  # "blank" | "local" | "gitea"
    gitea_repo: str = ""


class UpdateProjectRequest(BaseModel):
    name: str | None = None
    description: str | None = None


class UpdateProjectFileRequest(BaseModel):
    content: str


class CommitProjectRequest(BaseModel):
    message: str


class StageGitFileRequest(BaseModel):
    path: str


@router.get("/projects")
async def list_projects(user_id: str = Depends(get_current_user_id)):
    store = get_factory_v2_store()
    return [asdict(p) for p in store.list_for_user(user_id)]


@router.get("/projects/{project_id}")
async def get_project(project_id: int, user_id: str = Depends(get_current_user_id)):
    project = _get_project_or_404(project_id, user_id)
    return asdict(project)


@router.post("/projects")
async def create_project(
    req: CreateProjectRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_factory_v2_store()
    user_home = _get_user_home_or_raise(user_id)

    if req.create_mode == "blank":
        resolved = _resolve_dir_path(req.dir_path, user_home)
        if resolved.exists():
            raise HTTPException(409, f"目录已存在: {req.dir_path}")
        resolved.mkdir(parents=True, exist_ok=False)
    elif req.create_mode == "local":
        resolved = _resolve_dir_path(req.dir_path, user_home)
        if not resolved.exists() or not resolved.is_dir():
            raise HTTPException(404, f"目录不存在: {req.dir_path}")
    elif req.create_mode == "gitea":
        # TODO: clone gitea repo
        resolved = _resolve_dir_path(req.dir_path, user_home)
        resolved.mkdir(parents=True, exist_ok=True)

    project = store.create(
        user_id=user_id,
        name=req.name,
        description=req.description,
        dir_path=req.dir_path,
        create_mode=req.create_mode,
        gitea_repo=req.gitea_repo,
    )
    return asdict(project)


@router.patch("/projects/{project_id}")
async def update_project(
    project_id: int,
    req: UpdateProjectRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_factory_v2_store()
    project = store.update_for_user(project_id, user_id, name=req.name, description=req.description)
    if not project:
        raise HTTPException(404, "项目不存在")
    return asdict(project)


@router.delete("/projects/{project_id}")
async def delete_project(project_id: int, user_id: str = Depends(get_current_user_id)):
    store = get_factory_v2_store()
    if not store.delete_for_user(project_id, user_id):
        raise HTTPException(404, "项目不存在")
    return {"ok": True}


# ── project sessions ────────────────────────────────────────────────────────


class RegisterSessionRequest(BaseModel):
    session_id: str
    session_type: str  # "requirements" | "ui_design" | "coding"
    label: str = ""
    solution_id: str = ""
    biz_role_id: str = ""


@router.get("/projects/{project_id}/sessions")
async def list_project_sessions(project_id: int, user_id: str = Depends(get_current_user_id)):
    _get_project_or_404(project_id, user_id)
    store = get_factory_v2_store()
    return [asdict(s) for s in store.list_sessions(project_id)]


@router.post("/projects/{project_id}/sessions")
async def register_project_session(
    project_id: int,
    req: RegisterSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    store = get_factory_v2_store()
    session = store.add_session(
        project_id=project_id,
        session_id=req.session_id,
        session_type=req.session_type,
        label=req.label,
        solution_id=req.solution_id,
        biz_role_id=req.biz_role_id,
    )
    return asdict(session)


@router.delete("/projects/{project_id}/sessions/{session_id}")
async def remove_project_session(
    project_id: int,
    session_id: str,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    store = get_factory_v2_store()
    if not store.remove_session(project_id, session_id):
        raise HTTPException(404, "会话不存在")
    return {"ok": True}


# ── board tasks ────────────────────────────────────────────────────────────


class CreateBoardTaskRequest(BaseModel):
    title: str
    description: str = ""
    status: str = "unassigned"
    assignee_type: str = "user"
    assignee_name: str = ""
    agent_config_id: int | None = None
    session_id: str | None = None
    solution_id: str | None = None
    biz_role_id: str | None = None


class UpdateBoardTaskRequest(BaseModel):
    title: str | None = None
    description: str | None = None
    status: str | None = None
    assignee_type: str | None = None
    assignee_name: str | None = None
    agent_config_id: int | None = None
    clear_agent_config_id: bool = False
    session_id: str | None = None
    clear_session_id: bool = False
    solution_id: str | None = None
    clear_solution_id: bool = False
    biz_role_id: str | None = None
    clear_biz_role_id: bool = False


@router.get("/projects/{project_id}/board-tasks")
async def list_board_tasks(project_id: int, user_id: str = Depends(get_current_user_id)):
    _get_project_or_404(project_id, user_id)
    store = get_factory_v2_store()
    return [asdict(task) for task in store.list_tasks(project_id)]


@router.post("/projects/{project_id}/board-tasks")
async def create_board_task(
    project_id: int,
    req: CreateBoardTaskRequest,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    title = req.title.strip()
    if not title:
        raise HTTPException(400, "任务标题不能为空")
    if req.assignee_type not in {"user", "agent"}:
        raise HTTPException(400, "assignee_type 仅支持 user 或 agent")
    status = "unassigned" if req.assignee_type == "user" else req.status
    store = get_factory_v2_store()
    task = store.create_task(
        project_id,
        title=title,
        description=req.description.strip(),
        status=status,
        assignee_type=req.assignee_type,
        assignee_name=req.assignee_name.strip(),
        agent_config_id=req.agent_config_id,
        session_id=req.session_id,
        solution_id=req.solution_id,
        biz_role_id=req.biz_role_id,
    )
    return asdict(task)


@router.patch("/projects/{project_id}/board-tasks/{task_id}")
async def update_board_task(
    project_id: int,
    task_id: int,
    req: UpdateBoardTaskRequest,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    store = get_factory_v2_store()
    payload = req.model_dump(exclude_unset=True)
    assignee_type = payload.get("assignee_type")
    status = payload.get("status")
    if assignee_type is not None and assignee_type not in {"user", "agent"}:
        raise HTTPException(400, "assignee_type 仅支持 user 或 agent")
    if assignee_type == "user":
        status = "unassigned"

    updates: dict[str, object] = {}
    if "title" in payload:
        updates["title"] = (req.title or "").strip()
    if "description" in payload:
        updates["description"] = (req.description or "").strip()
    if "status" in payload or assignee_type == "user":
        updates["status"] = status
    if "assignee_type" in payload:
        updates["assignee_type"] = assignee_type
    if "assignee_name" in payload:
        updates["assignee_name"] = (req.assignee_name or "").strip()
    if req.clear_agent_config_id:
        updates["agent_config_id"] = None
    elif "agent_config_id" in payload:
        updates["agent_config_id"] = req.agent_config_id
    if req.clear_session_id:
        updates["session_id"] = None
    elif "session_id" in payload:
        updates["session_id"] = req.session_id
    if req.clear_solution_id:
        updates["solution_id"] = None
    elif "solution_id" in payload:
        updates["solution_id"] = req.solution_id
    if req.clear_biz_role_id:
        updates["biz_role_id"] = None
    elif "biz_role_id" in payload:
        updates["biz_role_id"] = req.biz_role_id

    task = store.update_task(task_id, project_id, **updates)
    if not task:
        raise HTTPException(404, "任务不存在")
    return asdict(task)


# ── agent configs ──────────────────────────────────────────────────────────


class CreateAgentConfigRequest(BaseModel):
    alias: str
    agent_key: str = ""
    solution_id: str = ""
    biz_role_id: str = ""
    sort_order: int = 0


class UpdateAgentConfigRequest(BaseModel):
    alias: str | None = None
    agent_key: str | None = None
    solution_id: str | None = None
    biz_role_id: str | None = None
    sort_order: int | None = None


@router.get("/projects/{project_id}/agent-configs")
async def list_agent_configs(project_id: int, user_id: str = Depends(get_current_user_id)):
    _get_project_or_404(project_id, user_id)
    store = get_factory_v2_store()
    return [asdict(c) for c in store.list_agent_configs(project_id)]


@router.post("/projects/{project_id}/agent-configs")
async def create_agent_config(
    project_id: int,
    req: CreateAgentConfigRequest,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    store = get_factory_v2_store()
    agent_key = req.agent_key.strip() if req.agent_key else f"agent_{int(datetime.now(timezone.utc).timestamp() * 1000)}"
    try:
        config = store.add_agent_config(
            project_id=project_id,
            agent_key=agent_key,
            alias=req.alias,
            solution_id=req.solution_id,
            biz_role_id=req.biz_role_id,
            sort_order=req.sort_order,
        )
    except Exception as exc:
        if "UNIQUE constraint" in str(exc):
            raise HTTPException(409, f"agent_key '{req.agent_key}' 已存在") from exc
        raise
    return asdict(config)


@router.patch("/projects/{project_id}/agent-configs/{config_id}")
async def update_agent_config(
    project_id: int,
    config_id: int,
    req: UpdateAgentConfigRequest,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    store = get_factory_v2_store()
    config = store.update_agent_config(
        config_id,
        project_id,
        alias=req.alias,
        agent_key=req.agent_key,
        solution_id=req.solution_id,
        biz_role_id=req.biz_role_id,
        sort_order=req.sort_order,
    )
    if not config:
        raise HTTPException(404, "智能体配置不存在")
    return asdict(config)


@router.delete("/projects/{project_id}/agent-configs/{config_id}")
async def delete_agent_config(
    project_id: int,
    config_id: int,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    store = get_factory_v2_store()
    if not store.delete_agent_config(config_id, project_id):
        raise HTTPException(404, "智能体配置不存在")
    return {"ok": True}


@router.get("/projects/{project_id}/published-apps")
async def list_project_published_apps(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    store = get_factory_v2_store()
    sessions = store.list_sessions(project_id)
    session_ids = {s.session_id for s in sessions}
    if not session_ids:
        return {"items": []}
    service = get_publish_service()
    items = await service.list_apps(user_id=user_id, session_ids=session_ids)
    return {"items": items}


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

    _, branch, _ = await _run_git(project_root, "branch", "--show-current", check=False, timeout=5)
    _, remote_url, _ = await _run_git(project_root, "remote", "get-url", "origin", check=False, timeout=5)
    _, status_output, _ = await _run_git(project_root, "status", "--porcelain=v1", timeout=10)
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

    # Check if the file is untracked
    _, status_output, _ = await _run_git(
        project_root, "status", "--porcelain=v1", "--", path, check=False, timeout=5,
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

    # For tracked files, get diff (staged + unstaged)
    _, diff_output, _ = await _run_git(
        project_root, "diff", "HEAD", "--", path, check=False, timeout=10,
    )
    if not diff_output:
        # Maybe only staged changes
        _, diff_output, _ = await _run_git(
            project_root, "diff", "--cached", "--", path, check=False, timeout=10,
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
        _, remote_url, _ = await _run_git(project_root, "remote", "get-url", "origin", check=False, timeout=5)
        repo_url = remote_url.strip()
    if not repo_url:
        raise HTTPException(400, "项目没有绑定仓库，不能提交和推送")
    message = req.message.strip()
    if not message:
        raise HTTPException(422, "提交说明不能为空")

    await _ensure_origin(project_root, repo_url)
    _, staged_output, _ = await _run_git(project_root, "diff", "--cached", "--name-only", timeout=10)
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
