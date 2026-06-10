"""Routes for software factory v2."""

from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import asdict
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from blade_agent.host._engine_runtime import _resolve_user_home_host_path

from ..deps import get_current_user_id, get_engine, get_factory_v2_store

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
        rel = host_path.relative_to(user_home)
        return f"/root/{rel}" if str(rel) != "." else "/root"
    except ValueError:
        return str(host_path)


def _resolve_dir_path(dir_path: str, user_home: Path) -> Path:
    """Map /root/... to user_home/..., reject anything else."""
    if dir_path == "/root":
        return user_home
    if dir_path.startswith("/root/"):
        rel = dir_path[len("/root/"):]
        resolved = (user_home / rel).resolve()
        if not str(resolved).startswith(str(user_home.resolve())):
            raise HTTPException(403, "路径越界")
        return resolved
    raise HTTPException(400, "路径必须以 /root 开头")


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
            if child.name.startswith("."):
                continue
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


@router.get("/projects")
async def list_projects(user_id: str = Depends(get_current_user_id)):
    store = get_factory_v2_store()
    return [asdict(p) for p in store.list_for_user(user_id)]


@router.get("/projects/{project_id}")
async def get_project(project_id: int, user_id: str = Depends(get_current_user_id)):
    store = get_factory_v2_store()
    project = store.get_for_user(project_id, user_id)
    if not project:
        raise HTTPException(404, "项目不存在")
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
    store = get_factory_v2_store()
    project = store.get_for_user(project_id, user_id)
    if not project:
        raise HTTPException(404, "项目不存在")
    return [asdict(s) for s in store.list_sessions(project_id)]


@router.post("/projects/{project_id}/sessions")
async def register_project_session(
    project_id: int,
    req: RegisterSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_factory_v2_store()
    project = store.get_for_user(project_id, user_id)
    if not project:
        raise HTTPException(404, "项目不存在")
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
    store = get_factory_v2_store()
    project = store.get_for_user(project_id, user_id)
    if not project:
        raise HTTPException(404, "项目不存在")
    if not store.remove_session(project_id, session_id):
        raise HTTPException(404, "会话不存在")
    return {"ok": True}
