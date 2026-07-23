"""Routes for Agent Board."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote, urlparse, urlsplit, urlunsplit

from fastapi import APIRouter, Depends, HTTPException, Query, Request, UploadFile
from pydantic import BaseModel
from sqlalchemy.exc import IntegrityError
from starlette.datastructures import UploadFile as StarletteUploadFile

from blade_agent.host.container_paths import container_workspace_path
from blade_agent.host._engine_runtime import _resolve_user_home_host_path
from blade_agent.host.agent_board.models import (
    AgentBoardProject,
    AgentBoardTask,
    AgentBoardTaskStatus,
)
from blade_agent.host.sessions import SessionStatus
from blade_agent.host.agent_board.local_git import LocalProjectRepository, task_branch
from blade_agent.host.agent_board.session_git_refs import (
    SessionGitError as LocalGitError,
)
from blade_agent.server.auth import PLATFORM_USER_ID, AuthenticatedUser, UserDB
from blade_agent.server.bridge import create_socket_bridge, status_room
from blade_agent.services.sandbox_port_pool import SandboxPortPoolExhausted
from ._agent_board_bootstrap import resolve_bootstrap_model, start_project_bootstrap
from ._agent_board_messages import build_headless_message
from ._agent_board_project_dir import (
    prepare_project_directory,
    rollback_project_directory,
)
from ._agent_board_notify import notify_origin_session
from ._agent_board_project_fs import (
    delete_linked_sessions,
    delete_project_dir,
    managed_project_container_path,
    validate_linked_session_id,
    validate_linked_sessions,
    validate_project_dir_deletable,
)
from ._agent_board_runtime import (
    HEADLESS_TASK_OUTPUT_SCHEMA,
    session_display_fields,
    sync_task_runtime_events,
    task_runtime_summary,
)
from ._agent_board_uploads import (
    PROJECT_UPLOAD_FORM_MAX_FILES,
    validate_project_content_path,
    validate_project_uploads,
    write_project_uploads,
)
from ._project_import_export import (
    _resolve_project_dir,
    build_download_response,
    export_project_sse,
    import_project,
    preview_project_import,
)

from ..deps import (
    get_background_sessions,
    get_current_auth,
    get_current_user_id,
    get_engine,
    get_agent_board_store,
    get_publish_service,
    get_sandbox_port_pool,
    get_socketio_server,
    get_user_db,
    validate_model_selection,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/agent-board", tags=["agent-board"])
APP_DEV_SOLUTION_ID = "app-dev"
APP_DEV_DEFAULT_ROLE_ID = "default"


def agent_board_project_room(project_id: int) -> str:
    return f"agent-board:project:{project_id}"


def _ensure_user_sandbox_ports(session_id: str, workspace: Path) -> None:
    """Ensure the user's shared sandbox port block for headless sessions."""
    del workspace
    session = get_engine().session_manager.index.get(session_id)
    if session is not None:
        get_sandbox_port_pool().ensure_user_block(session.user_id)


def _settle_session_from_submit_result(task: AgentBoardTask) -> None:
    if not task.session_id:
        return
    engine = get_engine()
    session = engine.session_manager.index.get(task.session_id)
    if session is None or session.status.value not in {"running", "streaming"}:
        return
    events = get_agent_board_store().list_task_events(task.project_id, task.id)
    submit_event = next(
        (event for event in reversed(events) if event.kind == "submit_result"), None
    )
    if submit_event is None:
        return
    engine.session_manager.index.update_status(
        task.session_id,
        SessionStatus.FAILED if submit_event.err_msg else SessionStatus.COMPLETED,
    )


def _task_payload(task: AgentBoardTask) -> dict[str, object]:
    payload = asdict(task)
    payload.update(session_display_fields(task.session_id))
    payload.update(task_runtime_summary(task))
    return payload


def _task_payloads(tasks: list[AgentBoardTask]) -> list[dict[str, object]]:
    return [_task_payload(task) for task in tasks]


async def emit_board_task_changed(
    project_id: int, task: AgentBoardTask, action: str
) -> None:
    try:
        sio = get_socketio_server()
    except AssertionError:
        return
    await sio.emit(
        "agent-board:board-task:changed",
        {"project_id": project_id, "action": action, "task": _task_payload(task)},
        room=agent_board_project_room(project_id),
    )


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
    rel = Path(dir_path[len("/root/") :])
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


def _get_project_or_404(project_id: int, user_id: str) -> AgentBoardProject:
    store = get_agent_board_store()
    project = store.get_for_user(project_id, user_id)
    if not project:
        raise HTTPException(404, "项目不存在")
    return project


def _ensure_local_git_source(project: AgentBoardProject) -> None:
    if project.code_source != "local_git":
        raise HTTPException(409, "项目尚未迁移到本地代码库")


def _start_project_bootstrap(
    project: AgentBoardProject,
    user_id: str,
    uploaded_files: list[str] | None = None,
    has_include: bool = False,
    model: str | None = None,
    enable_thinking: bool | None = None,
    auto_name: bool = False,
) -> str:
    return start_project_bootstrap(
        project,
        user_id,
        solution_id=APP_DEV_SOLUTION_ID,
        biz_role_id=APP_DEV_DEFAULT_ROLE_ID,
        pre_init_hook=_ensure_user_sandbox_ports,
        resolve_dir_path=_resolve_dir_path,
        get_user_home=_get_user_home_or_raise,
        uploaded_files=uploaded_files,
        has_include=has_include,
        model=model,
        enable_thinking=enable_thinking,
        auto_name=auto_name,
    )


def _resolve_project_root(
    project_id: int, user_id: str
) -> tuple[AgentBoardProject, Path, Path]:
    project = _get_project_or_404(project_id, user_id)
    user_home = _get_user_home_or_raise(user_id)
    project_root = _resolve_dir_path(project.dir_path, user_home).resolve()
    return project, user_home, project_root


async def _prepare_project_session_repository(
    project: AgentBoardProject,
    session_id: str,
    branch: str = "main",
) -> dict[str, str]:
    user_home = _get_user_home_or_raise(project.user_id)
    project_root = _resolve_dir_path(project.dir_path, user_home)
    repository = LocalProjectRepository.for_project(
        user_home, project_root, project.id
    )
    workspace = get_engine().session_manager.sandbox_workspace_for_session(session_id)
    return await asyncio.to_thread(
        repository.prepare_session_worktree, workspace, branch
    )


def _resolve_project_file_path(
    project_id: int, file_path: str, user_id: str
) -> tuple[AgentBoardProject, Path, Path]:
    project, user_home, project_root = _resolve_project_root(project_id, user_id)
    resolved = _resolve_dir_path(file_path, user_home).resolve()
    if resolved != project_root and project_root not in resolved.parents:
        raise HTTPException(403, "路径越界")
    return project, user_home, resolved


def _resolve_project_relative_path(
    project_id: int, relative_path: str, user_id: str
) -> tuple[AgentBoardProject, Path, Path]:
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
        stdout_bytes, stderr_bytes = await asyncio.wait_for(
            proc.communicate(), timeout=timeout
        )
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
        status = (
            "untracked"
            if xy == "??"
            else "staged"
            if staged and not worktree
            else "modified"
        )
        changes.append(
            {
                "path": raw_path,
                "index_status": xy[0],
                "worktree_status": xy[1],
                "status": status,
            }
        )
    return changes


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
        for child in sorted(
            resolved.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower())
        ):
            if child.name == ".git":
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
    return {
        "exists": resolved.exists(),
        "is_dir": resolved.is_dir() if resolved.exists() else False,
    }


# ── project CRUD ────────────────────────────────────────────────────────────


class CreateProjectRequest(BaseModel):
    name: str
    description: str = ""
    create_mode: str  # "blank" | "local"
    source_path: str = ""  # local 模式的一次性复制来源
    auto_name: bool = False
    model: str = ""
    enable_thinking: bool | None = None


class UpdateProjectRequest(BaseModel):
    name: str | None = None
    description: str | None = None


@router.get("/projects")
async def list_projects(user_id: str = Depends(get_current_user_id)):
    store = get_agent_board_store()
    return [asdict(p) for p in store.list_for_user(user_id)]


@router.get("/projects/{project_id}")
async def get_project(project_id: int, user_id: str = Depends(get_current_user_id)):
    project = _get_project_or_404(project_id, user_id)
    return asdict(project)


def _ensure_session_board_project(session_id: str, user_id: str) -> AgentBoardProject:
    engine = get_engine()
    session = engine.session_manager.index.get(session_id)
    if session is None or session.user_id != user_id:
        raise HTTPException(404, "会话不存在")

    store = get_agent_board_store()
    existing = store.get_by_session_for_user(session_id, user_id)
    if existing is not None:
        return existing

    project = store.create(
        user_id=user_id,
        name=session.intent or "看板项目",
        description="由当前会话自动创建的 Agent Board 看板。",
        dir_path=container_workspace_path(session_id),
        create_mode="local",
    )
    project_root = _resolve_dir_path(project.dir_path, _get_user_home_or_raise(user_id))
    repository = LocalProjectRepository.for_project(
        _get_user_home_or_raise(user_id), project_root, project.id
    )
    repository.bootstrap()
    repository.prepare_session_worktree(project_root)
    store.add_session(
        project_id=project.id,
        session_id=session_id,
        session_type="conversation",
        label=session.intent or "看板会话",
        solution_id=session.solution_id or "",
        biz_role_id=session.biz_role_id or "",
    )
    return project


@router.get("/sessions/{session_id}/board-project")
async def get_session_board_project(
    session_id: str, user_id: str = Depends(get_current_user_id)
):
    project = _ensure_session_board_project(session_id, user_id)
    return asdict(project)


@router.post("/projects")
async def create_project(
    request: Request,
    current_auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_id = current_auth.user_id
    files: list[UploadFile | StarletteUploadFile] = []
    import_zip: UploadFile | StarletteUploadFile | None = None
    content_type = request.headers.get("content-type", "")
    if (
        "multipart/form-data" in content_type
        or "application/x-www-form-urlencoded" in content_type
    ):
        form = await request.form(max_files=PROJECT_UPLOAD_FORM_MAX_FILES)
        files = [
            item
            for item in form.getlist("files")
            if isinstance(item, (UploadFile, StarletteUploadFile))
        ]
        validate_project_uploads(files)
        raw_import = form.get("import_zip")
        if isinstance(raw_import, (UploadFile, StarletteUploadFile)):
            import_zip = raw_import
        req = CreateProjectRequest(
            name=str(form.get("name") or ""),
            description=str(form.get("description") or ""),
            create_mode=str(form.get("create_mode") or "blank"),
            source_path=str(form.get("source_path") or ""),
            auto_name=str(form.get("auto_name") or "").lower() == "true",
            model=str(form.get("model") or ""),
            enable_thinking=str(form.get("enable_thinking") or "").lower() == "true"
            if form.get("enable_thinking") is not None
            else None,
        )
    else:
        req = CreateProjectRequest.model_validate(await request.json())
    selected_model = None
    if req.model.strip():
        try:
            selected_model = await asyncio.to_thread(
                validate_model_selection, req.model
            )
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
    else:
        selected_model = await asyncio.to_thread(resolve_bootstrap_model, user_id)
    store = get_agent_board_store()
    user_home = _get_user_home_or_raise(user_id)
    project = store.create(
        user_id=user_id,
        name=req.name,
        description=req.description,
        dir_path="",
        create_mode=req.create_mode,
    )
    managed_dir_path = managed_project_container_path(project.id)
    project = store.update_for_user(project.id, user_id, dir_path=managed_dir_path)
    assert project is not None
    resolved = _resolve_dir_path(managed_dir_path, user_home)
    created_project_dir = False
    try:
        resolved, created_project_dir = prepare_project_directory(
            req.create_mode,
            managed_dir_path,
            user_home,
            _resolve_dir_path,
            source_path=req.source_path,
        )
        uploaded_files = await write_project_uploads(resolved, files)

        # 导入 zip：解压到 .include/
        has_include = False
        if import_zip is not None:
            import io
            import zipfile

            include_dir = resolved / ".include"
            include_dir.mkdir(parents=True, exist_ok=True)
            zip_data = await import_zip.read()
            with zipfile.ZipFile(io.BytesIO(zip_data)) as zf:
                for info in zf.infolist():
                    if info.is_dir():
                        continue
                    parts = info.filename.split("/")
                    rel_path = (
                        "/".join(parts[1:])
                        if len(parts) > 1
                        and all(
                            m.filename.startswith(parts[0] + "/")
                            for m in zf.infolist()
                            if not m.is_dir()
                        )
                        else info.filename
                    )
                    if not rel_path:
                        continue
                    validate_project_content_path(rel_path)
                    include_root = include_dir.resolve()
                    dest = (include_root / rel_path).resolve()
                    if not dest.is_relative_to(include_root):
                        continue
                    validate_project_content_path(
                        dest.relative_to(include_root).as_posix()
                    )
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(zf.read(info))
            has_include = True
        repository = LocalProjectRepository.for_project(user_home, resolved, project.id)
        await asyncio.to_thread(
            repository.bootstrap,
            resolved / ".include" if has_include else None,
        )
        initialization_session_id = _start_project_bootstrap(
            project,
            user_id,
            uploaded_files=uploaded_files,
            has_include=has_include,
            model=selected_model,
            enable_thinking=req.enable_thinking,
            auto_name=req.auto_name,
        )
    except Exception as exc:
        LocalProjectRepository.for_project(user_home, resolved, project.id).delete()
        store.delete_for_user(project.id, user_id)
        rollback_project_directory(resolved, created=created_project_dir)
        if isinstance(exc, SandboxPortPoolExhausted):
            raise HTTPException(409, str(exc)) from exc
        raise
    return {**asdict(project), "initialization_session_id": initialization_session_id}


@router.patch("/projects/{project_id}")
async def update_project(
    project_id: int,
    req: UpdateProjectRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_agent_board_store()
    existing = store.get_for_user(project_id, user_id)
    if not existing:
        raise HTTPException(404, "项目不存在")
    project = store.update_for_user(
        project_id,
        user_id,
        name=req.name,
        description=req.description,
    )
    if not project:
        raise HTTPException(404, "项目不存在")
    return asdict(project)


@router.post("/projects/{project_id}/sync-repo")
async def sync_project_repo(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project = _get_project_or_404(project_id, user_id)
    _ensure_local_git_source(project)
    user_home = _get_user_home_or_raise(user_id)
    repository = LocalProjectRepository.for_project(
        user_home, _resolve_dir_path(project.dir_path, user_home), project.id
    )
    try:
        result = await asyncio.to_thread(repository.materialize)
    except LocalGitError as exc:
        raise HTTPException(409, str(exc)) from exc
    return asdict(result)


def _migration_source(
    project: AgentBoardProject,
    repository: LocalProjectRepository,
    legacy: dict[str, str],
) -> tuple[str, str, str]:
    repo = legacy.get("gitea_repo", "").strip()
    host = legacy.get("gitea_host", "").strip().rstrip("/")
    repo_is_absolute = bool(urlparse(repo).scheme) or repo.startswith("git@")
    legacy_url = f"{host}/{repo}" if host and repo and not repo_is_absolute else repo
    legacy_source, legacy_username, legacy_password = _sanitize_git_url(legacy_url)

    recorded = project.source_repo_url.strip()
    if recorded and (
        bool(urlparse(recorded).scheme)
        or Path(recorded).is_absolute()
        or recorded.startswith("git@")
    ):
        source, username, password = _sanitize_git_url(recorded)
        if source == legacy_source and not password:
            return source, legacy_username or username, legacy_password
        return source, username, password
    if legacy_source and (
        bool(urlparse(legacy_source).scheme)
        or Path(legacy_source).is_absolute()
        or legacy_source.startswith("git@")
    ):
        return legacy_source, legacy_username, legacy_password
    origin = repository.worktree_origin()
    if origin and not origin.startswith("file://"):
        return _sanitize_git_url(origin)
    return "", "", ""


def _migration_git_env(
    source_url: str,
    user_id: str,
    user_db: UserDB,
    legacy: dict[str, str],
    inline_username: str = "",
    inline_password: str = "",
) -> dict[str, str] | None:
    if urlparse(source_url).scheme not in {"http", "https"}:
        return None
    user_env = user_db.get_env_bucket(user_id, "global")
    platform_env = user_db.get_env_bucket(PLATFORM_USER_ID, "global")
    token = (
        legacy.get("gitea_pat", "")
        or user_env.get("GIT_PASSWORD")
        or user_env.get("GIT_ACCESS_TOKEN")
        or user_env.get("GITEA_TOKEN")
        or platform_env.get("GIT_PASSWORD")
        or platform_env.get("GIT_ACCESS_TOKEN")
        or platform_env.get("GITEA_TOKEN")
        or os.environ.get("GIT_PASSWORD")
        or os.environ.get("GIT_ACCESS_TOKEN")
        or os.environ.get("GITEA_TOKEN")
        or ""
    )
    if not token:
        if not inline_password:
            return None
    username = inline_username if inline_password else inline_username or "git"
    password = inline_password or token
    auth = base64.b64encode(f"{username}:{password}".encode()).decode()
    env = os.environ.copy()
    env["GIT_CONFIG_COUNT"] = "1"
    env["GIT_CONFIG_KEY_0"] = "http.extraHeader"
    env["GIT_CONFIG_VALUE_0"] = f"Authorization: Basic {auth}"
    return env


def _sanitize_git_url(source_url: str) -> tuple[str, str, str]:
    """Remove URL userinfo before persisting the migration record."""
    parsed = urlsplit(source_url)
    if not parsed.scheme or (
        parsed.username is None and parsed.password is None
    ):
        return source_url, "", ""
    host = parsed.hostname or ""
    if ":" in host:
        host = f"[{host}]"
    if parsed.port is not None:
        host = f"{host}:{parsed.port}"
    username = unquote(parsed.username or "")
    password = unquote(parsed.password or "")
    if parsed.scheme == "ssh" and parsed.username:
        host = f"{parsed.username}@{host}"
    sanitized = urlunsplit(
        (parsed.scheme, host, parsed.path, parsed.query, parsed.fragment)
    )
    return sanitized, username, password


@router.post("/projects/{project_id}/migrate-to-local-git")
async def migrate_project_to_local_git(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
    user_db: UserDB = Depends(get_user_db),
):
    store = get_agent_board_store()
    project, user_home, project_root = _resolve_project_root(project_id, user_id)
    repository = LocalProjectRepository.for_project(
        user_home, project_root, project.id
    )
    if project.code_source == "local_git":
        if not repository.exists():
            raise HTTPException(409, "项目记录已是本地代码库，但仓库不存在")
        try:
            await asyncio.to_thread(
                repository.set_worktree_origin, repository.file_url
            )
        except LocalGitError as exc:
            raise HTTPException(409, str(exc)) from exc
        return {
            "state": "already_migrated",
            "message": "项目已经迁移到本地代码库",
            "code_source": "local_git",
            "source_repo_url": project.source_repo_url,
            "repo_url": repository.container_url,
        }
    if project.code_source != "gitea":
        raise HTTPException(409, "当前项目不是可迁移的 Gitea 项目")

    legacy = store.get_legacy_gitea_details(project.id, user_id)
    source_url, inline_username, inline_password = _migration_source(
        project, repository, legacy
    )
    if not source_url:
        raise HTTPException(409, "未找到项目原 Gitea 仓库地址")
    env = _migration_git_env(
        source_url,
        user_id,
        user_db,
        legacy,
        inline_username=inline_username,
        inline_password=inline_password,
    )
    try:
        migration = await asyncio.to_thread(
            repository.migrate_from, source_url, env=env
        )
        dirty = await asyncio.to_thread(repository.worktree_dirty)
        worktree_head = await asyncio.to_thread(repository.worktree_head)
    except LocalGitError as exc:
        raise HTTPException(409, str(exc)) from exc

    if dirty:
        raise HTTPException(
            409,
            detail={
                "state": "worktree_dirty",
                "message": "本地代码库已准备完成，但项目目录有未提交修改。请处理现场后重试，系统不会覆盖这些修改。",
                "repo_url": repository.container_url,
            },
        )
    if worktree_head != migration.default_sha:
        raise HTTPException(
            409,
            detail={
                "state": "worktree_diverged",
                "message": "本地代码库已准备完成，但项目目录不在 Gitea 默认版本。请先切回默认分支并确认 HEAD 与远端一致后重试，系统不会重置当前历史。",
                "repo_url": repository.container_url,
            },
        )

    switched = store.set_code_source_for_user(
        project.id,
        user_id,
        "local_git",
        source_repo_url=source_url,
        expected_source="gitea",
    )
    if switched is None:
        current = store.get_for_user(project.id, user_id)
        if current is None or current.code_source != "local_git":
            raise HTTPException(409, "项目代码源已被其他操作修改，请刷新后重试")
    try:
        await asyncio.to_thread(repository.set_worktree_origin, repository.file_url)
    except LocalGitError as exc:
        store.set_code_source_for_user(
            project.id,
            user_id,
            "gitea",
            source_repo_url=source_url,
            expected_source="local_git",
        )
        raise HTTPException(409, f"更新项目目录 origin 失败：{exc}") from exc

    return {
        "state": "migrated",
        "message": "已迁移到本地代码库",
        "code_source": "local_git",
        "source_repo_url": source_url,
        "repo_url": repository.container_url,
        "default_branch": migration.default_branch,
        "default_sha": migration.default_sha,
        "ref_count": migration.ref_count,
    }


@router.delete("/projects/{project_id}")
async def delete_project(project_id: int, user_id: str = Depends(get_current_user_id)):
    store = get_agent_board_store()
    project = store.get_for_user(project_id, user_id)
    if not project:
        raise HTTPException(404, "项目不存在")
    user_home = _get_user_home_or_raise(user_id)
    validate_linked_sessions(project.id, store, get_engine(), user_id)
    validate_project_dir_deletable(project, user_home, _resolve_dir_path)
    await delete_linked_sessions(project.id, store, get_engine(), user_id, user_home)
    delete_project_dir(project, user_home, _resolve_dir_path)
    LocalProjectRepository.for_project(
        user_home, _resolve_dir_path(project.dir_path, user_home), project.id
    ).delete()
    store.delete_for_user(project_id, user_id)
    return {"ok": True}


# ── project sessions ────────────────────────────────────────────────────────


class RegisterSessionRequest(BaseModel):
    session_id: str
    session_type: str  # "requirements" | "ui_design" | "coding"
    label: str = ""
    solution_id: str = ""
    biz_role_id: str = ""


@router.get("/projects/{project_id}/sessions")
async def list_project_sessions(
    project_id: int, user_id: str = Depends(get_current_user_id)
):
    _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    engine = get_engine()
    result = []
    for session in store.list_sessions(project_id):
        data = asdict(session)
        linked_session = engine.session_manager.index.get(session.session_id)
        intent = (linked_session.intent or "").strip() if linked_session else ""
        if intent:
            data["label"] = intent
        result.append(data)
    return result


@router.post("/projects/{project_id}/sessions")
async def register_project_session(
    project_id: int,
    req: RegisterSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    project = _get_project_or_404(project_id, user_id)
    _ensure_local_git_source(project)
    session_id = validate_linked_session_id(req.session_id)
    linked_session = get_engine().session_manager.index.get(session_id)
    if linked_session is None:
        raise HTTPException(404, "会话不存在")
    if linked_session.user_id != user_id:
        raise HTTPException(403, "会话不属于当前用户")
    if linked_session.status.value in {"running", "streaming"}:
        raise HTTPException(409, "会话正在运行，暂时不能加入软件工厂项目")
    store = get_agent_board_store()
    existing_project = store.get_by_session(session_id)
    if existing_project is not None:
        raise HTTPException(409, "会话已经加入其他软件工厂项目")
    try:
        session = store.add_session(
            project_id,
            session_id,
            req.session_type,
            req.label,
            req.solution_id,
            req.biz_role_id,
        )
    except IntegrityError as exc:
        raise HTTPException(409, "会话已经加入其他软件工厂项目") from exc
    try:
        await _prepare_project_session_repository(project, session_id)
    except LocalGitError as exc:
        store.remove_session(project_id, session_id)
        raise HTTPException(409, str(exc)) from exc
    except Exception:
        store.remove_session(project_id, session_id)
        raise
    return asdict(session)


@router.delete("/projects/{project_id}/sessions/{session_id}")
async def remove_project_session(
    project_id: int,
    session_id: str,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    if not store.remove_session(project_id, session_id):
        raise HTTPException(404, "会话不存在")
    return {"ok": True}


# ── board task auto-run ────────────────────────────────────────────────────


_AUTO_RUN_STATUSES = {AgentBoardTaskStatus.TODO}


async def _run_task_headless(
    *,
    project_id: int,
    task: AgentBoardTask,
    message: str,
    session_id: str,
) -> None:
    engine = get_engine()
    sio = get_socketio_server()
    bridge = create_socket_bridge(sio, engine, session_id)

    async def _run_auto_task() -> None:
        repository_prepared = False
        try:
            project = get_agent_board_store().get(project_id)
            if project is None:
                raise RuntimeError("看板项目不存在")
            await _prepare_project_session_repository(
                project, session_id, task_branch(task.id)
            )
            repository_prepared = True
            await engine.chat(
                session_id,
                message,
                headless=True,
                event_handler=bridge,
                output_schema=HEADLESS_TASK_OUTPUT_SCHEMA,
            )
        except Exception as exc:
            logger.exception(
                "[agent-board] headless task failed: task=%d session=%s",
                task.id,
                session_id,
            )
            if not bridge.chat_ended:
                await sio.emit(
                    "system:error",
                    {"message": str(exc), "session_id": session_id},
                    room=session_id,
                )
                await sio.emit(
                    "chat:end",
                    {"session_id": session_id, "status": "failed"},
                    room=session_id,
                )
                await sio.emit(
                    "chat:end",
                    {"session_id": session_id, "status": "failed"},
                    room=status_room(session_id),
                )
        finally:
            get_background_sessions().pop(session_id, None)
            store = get_agent_board_store()
            updated_task = store.get_task(task.id, project_id)
            if updated_task is not None:
                sync_task_runtime_events(updated_task)
                _settle_session_from_submit_result(updated_task)
                if not repository_prepared and task.status == AgentBoardTaskStatus.TODO:
                    store.remove_session(project_id, session_id)
                    updated_task = store.update_task(
                        updated_task.id,
                        project_id,
                        session_id=None,
                    )
                if updated_task is not None:
                    project = store.get(project_id)
                    if project is not None:
                        from .agent_board_changes import record_task_revision

                        record_task_revision(project, updated_task)
                    if updated_task.status == AgentBoardTaskStatus.RUNNING:
                        updated_task = store.update_task(
                            updated_task.id,
                            project_id,
                            status=(
                                AgentBoardTaskStatus.REVIEW
                                if repository_prepared
                                else AgentBoardTaskStatus.TODO
                            ),
                        )
                if updated_task is not None:
                    await emit_board_task_changed(project_id, updated_task, "updated")
                    asyncio.create_task(
                        notify_origin_session(
                            updated_task, exclude_session_id=session_id
                        ),
                        name=f"board-notify:{updated_task.id}",
                    )

    bg_task = asyncio.create_task(
        _run_auto_task(), name=f"agent-board-auto:{session_id}"
    )
    get_background_sessions()[session_id] = bg_task


def _task_execution_solution(task: AgentBoardTask) -> tuple[str | None, str | None]:
    solution_id = (task.solution_id or "").strip() or None
    if solution_id is None:
        return None, None
    return solution_id, (task.biz_role_id or "").strip() or None


def _agent_config_solution(
    config: object | None, assignee_name: str
) -> tuple[str, str]:
    if config is None:
        return "", ""
    solution_id = (getattr(config, "solution_id", "") or "").strip()
    biz_role_id = (getattr(config, "biz_role_id", "") or "").strip()
    agent_key = (getattr(config, "agent_key", "") or "").strip()
    if agent_key == APP_DEV_DEFAULT_ROLE_ID and not solution_id and not biz_role_id:
        return APP_DEV_SOLUTION_ID, APP_DEV_DEFAULT_ROLE_ID
    if solution_id and not biz_role_id:
        biz_role_id = assignee_name or APP_DEV_DEFAULT_ROLE_ID
    return solution_id, biz_role_id


async def _maybe_auto_run_task(
    project_id: int, task: AgentBoardTask, user_id: str
) -> None:
    logger.info(
        "[agent-board] _maybe_auto_run_task called: task=%d status=%s assignee=%s",
        task.id,
        task.status,
        task.assignee_type,
    )
    if (
        task.status not in _AUTO_RUN_STATUSES
        or task.assignee_type != "agent"
        or task.session_id
    ):
        return
    store = get_agent_board_store()
    project = store.get_for_user(project_id, user_id)
    if not project:
        logger.warning("[agent-board] project not found for user %s", user_id)
        return
    if project.code_source != "local_git":
        return
    engine = get_engine()
    solution_id, biz_role_id = _task_execution_solution(task)
    session_id = engine.create_session(
        intent=f"看板任务 - {task.title}",
        user_id=user_id,
        solution_id=solution_id,
        biz_role_id=biz_role_id,
        model=resolve_bootstrap_model(user_id),
        is_headless=True,
        pre_init_hook=_ensure_user_sandbox_ports,
    )
    logger.info("[agent-board] auto-run: task=%d session=%s", task.id, session_id)
    store.update_task(
        task.id,
        project_id,
        session_id=session_id,
        solution_id=solution_id or "",
        biz_role_id=biz_role_id or "",
    )
    updated_task = store.get_task(task.id, project_id)
    if updated_task is not None:
        await emit_board_task_changed(project_id, updated_task, "updated")
        task = updated_task
    store.add_session(
        project_id=project_id,
        session_id=session_id,
        session_type="agent_board_task",
        label=task.title,
        solution_id=solution_id or "",
        biz_role_id=biz_role_id or "",
    )
    await _run_task_headless(
        project_id=project_id,
        task=task,
        message=build_headless_message(project, task),
        session_id=session_id,
    )


# ── board tasks ────────────────────────────────────────────────────────────


@router.get("/projects/{project_id}/board-tasks/{task_id}/events")
async def list_board_task_events(
    project_id: int,
    task_id: int,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    task = store.get_task(task_id, project_id)
    if not task:
        raise HTTPException(404, "任务不存在")
    sync_task_runtime_events(task)
    return [asdict(event) for event in store.list_task_events(project_id, task_id)]


class AddBoardTaskCommentRequest(BaseModel):
    message: str


def _is_session_running(session_id: str) -> bool:
    if session_id in get_background_sessions():
        return True
    session = get_engine().session_manager.index.get(session_id)
    return bool(session and session.status.value in {"running", "streaming"})


def _require_project_session(
    session_id: str, project_id: int, user_id: str
) -> None:
    session = get_engine().session_manager.index.get(session_id)
    if session is None or session.user_id != user_id:
        raise HTTPException(403, "session 不属于当前用户")
    linked_project = get_agent_board_store().get_by_session(session_id)
    if linked_project is None or linked_project.id != project_id:
        raise HTTPException(409, "session 不属于当前软件工厂项目")


@router.post("/projects/{project_id}/board-tasks/{task_id}/comments")
async def add_board_task_comment(
    project_id: int,
    task_id: int,
    req: AddBoardTaskCommentRequest,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    comment = req.message.strip()
    if not comment:
        raise HTTPException(400, "评论不能为空")
    store = get_agent_board_store()
    task = store.get_task(task_id, project_id)
    if not task:
        raise HTTPException(404, "任务不存在")
    now = datetime.now(timezone.utc).isoformat()
    store.add_task_event(
        project_id=project_id,
        task_id=task.id,
        session_id=task.session_id or "board",
        source_id=f"review-comment:{now}",
        kind="review_comment",
        description=comment,
        payload_json=json.dumps({"message": comment}, ensure_ascii=False),
        actor="user",
        created_at=now,
    )
    return _task_payload(task)


@router.post("/projects/{project_id}/board-tasks/{task_id}/rework")
async def request_board_task_rework(
    project_id: int,
    task_id: int,
    req: AddBoardTaskCommentRequest,
    user_id: str = Depends(get_current_user_id),
):
    project = _get_project_or_404(project_id, user_id)
    _ensure_local_git_source(project)
    comment = req.message.strip()
    if not comment:
        raise HTTPException(400, "返工说明不能为空")
    store = get_agent_board_store()
    task = store.get_task(task_id, project_id)
    if not task or not task.session_id:
        raise HTTPException(400, "这个卡片还没有关联任务会话")
    if _is_session_running(task.session_id):
        raise HTTPException(409, "任务会话正在运行，不能发起返工")
    now = datetime.now(timezone.utc).isoformat()
    store.add_task_event(
        project_id=project_id,
        task_id=task.id,
        session_id=task.session_id,
        source_id=f"rework-requested:{now}",
        kind="rework_requested",
        description=comment,
        payload_json=json.dumps({"message": comment}, ensure_ascii=False),
        actor="user",
        created_at=now,
    )
    updated_task = store.update_task(
        task.id,
        project_id,
        status=AgentBoardTaskStatus.RUNNING,
        assignee_type="agent",
        assignee_name=task.assignee_name or "default",
        solution_id=task.solution_id or "",
        biz_role_id=task.biz_role_id or "",
    )
    if not updated_task:
        raise HTTPException(404, "任务不存在")
    await emit_board_task_changed(project_id, updated_task, "updated")
    await _run_task_headless(
        project_id=project_id,
        task=updated_task,
        message=build_headless_message(project, updated_task, comment=comment),
        session_id=task.session_id,
    )
    return _task_payload(updated_task)


class CreateBoardTaskRequest(BaseModel):
    title: str
    description: str = ""
    status: AgentBoardTaskStatus = AgentBoardTaskStatus.TODO
    assignee_type: str = "user"
    assignee_name: str = ""
    agent_config_id: int | None = None
    session_id: str | None = None
    solution_id: str | None = None
    biz_role_id: str | None = None
    origin_session_id: str | None = None


class UpdateBoardTaskRequest(BaseModel):
    title: str | None = None
    description: str | None = None
    status: AgentBoardTaskStatus | None = None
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
async def list_board_tasks(
    project_id: int, user_id: str = Depends(get_current_user_id)
):
    _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    return _task_payloads(store.list_tasks(project_id))


@router.get("/projects/{project_id}/board-tasks/{task_id}")
async def get_board_task(
    project_id: int,
    task_id: int,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    task = store.get_task(task_id, project_id)
    if not task:
        raise HTTPException(404, "任务不存在")
    return _task_payload(task)


@router.post("/projects/{project_id}/board-tasks")
async def create_board_task(
    project_id: int,
    req: CreateBoardTaskRequest,
    user_id: str = Depends(get_current_user_id),
):
    _ensure_local_git_source(_get_project_or_404(project_id, user_id))
    title = req.title.strip()
    if not title:
        raise HTTPException(400, "任务标题不能为空")
    if req.assignee_type not in {"user", "agent"}:
        raise HTTPException(400, "assignee_type 仅支持 user 或 agent")
    status = AgentBoardTaskStatus.TODO if req.assignee_type == "user" else req.status
    store = get_agent_board_store()
    assignee_name = req.assignee_name.strip()
    agent_config_id = None
    solution_id = ""
    biz_role_id = ""
    if req.assignee_type == "agent":
        assignee_name = assignee_name or "default"
        agent_config_id = req.agent_config_id
        config = (
            store.get_agent_config(agent_config_id, project_id)
            if agent_config_id is not None
            else None
        )
        if agent_config_id is not None and config is None:
            raise HTTPException(404, "智能体配置不存在")
        if config is not None:
            assignee_name = assignee_name or config.agent_key
        config_solution_id, config_biz_role_id = _agent_config_solution(
            config, assignee_name
        )
        solution_id = (
            req.solution_id if req.solution_id is not None else config_solution_id
        )
        biz_role_id = (
            req.biz_role_id if req.biz_role_id is not None else config_biz_role_id
        )
    if req.session_id:
        _require_project_session(req.session_id, project_id, user_id)

    origin_session_id: str | None = None
    raw_origin = (req.origin_session_id or "").strip()
    if raw_origin:
        _require_project_session(raw_origin, project_id, user_id)
        origin_session_id = raw_origin

    task = store.create_task(
        project_id,
        title=title,
        description=req.description.strip(),
        status=status,
        assignee_type=req.assignee_type,
        assignee_name=assignee_name,
        agent_config_id=agent_config_id,
        session_id=req.session_id,
        solution_id=solution_id,
        biz_role_id=biz_role_id,
        origin_session_id=origin_session_id,
    )
    await emit_board_task_changed(project_id, task, "created")
    try:
        await _maybe_auto_run_task(project_id, task, user_id)
    except SandboxPortPoolExhausted as exc:
        raise HTTPException(409, str(exc)) from exc
    return _task_payload(store.get_task(task.id, project_id) or task)


@router.patch("/projects/{project_id}/board-tasks/{task_id}")
async def update_board_task(
    project_id: int,
    task_id: int,
    req: UpdateBoardTaskRequest,
    user_id: str = Depends(get_current_user_id),
):
    _ensure_local_git_source(_get_project_or_404(project_id, user_id))
    store = get_agent_board_store()
    current_task = store.get_task(task_id, project_id)
    if not current_task:
        raise HTTPException(404, "任务不存在")

    payload = req.model_dump(exclude_unset=True)
    assignee_type = payload.get("assignee_type")
    status = payload.get("status")
    if assignee_type is not None and assignee_type not in {"user", "agent"}:
        raise HTTPException(400, "assignee_type 仅支持 user 或 agent")

    if assignee_type == "user":
        status = AgentBoardTaskStatus.TODO

    updates: dict[str, object] = {}
    if "title" in payload:
        updates["title"] = (req.title or "").strip()
    if "description" in payload:
        updates["description"] = (req.description or "").strip()
    if "status" in payload or assignee_type == "user":
        updates["status"] = status
    if req.clear_session_id:
        updates["session_id"] = None
    elif "session_id" in payload:
        if req.session_id:
            _require_project_session(req.session_id, project_id, user_id)
        updates["session_id"] = req.session_id

    if assignee_type == "user":
        updates["assignee_type"] = "user"
        updates["assignee_name"] = (req.assignee_name or "").strip()
        updates["agent_config_id"] = None
        updates["solution_id"] = ""
        updates["biz_role_id"] = ""
    elif assignee_type == "agent":
        assignee_name = (req.assignee_name or "").strip() or "default"
        agent_config_id = req.agent_config_id
        config = (
            store.get_agent_config(agent_config_id, project_id)
            if agent_config_id is not None
            else None
        )
        if agent_config_id is not None and config is None:
            raise HTTPException(404, "智能体配置不存在")
        if config is not None:
            assignee_name = (req.assignee_name or "").strip() or config.agent_key
        updates["assignee_type"] = "agent"
        updates["assignee_name"] = assignee_name
        updates["agent_config_id"] = agent_config_id
        config_solution_id, config_biz_role_id = _agent_config_solution(
            config, assignee_name
        )
        solution_id = (
            req.solution_id if req.solution_id is not None else config_solution_id
        )
        biz_role_id = (
            req.biz_role_id if req.biz_role_id is not None else config_biz_role_id
        )
        updates["solution_id"] = solution_id
        updates["biz_role_id"] = biz_role_id
    else:
        if "assignee_name" in payload:
            updates["assignee_name"] = (req.assignee_name or "").strip()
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
    await emit_board_task_changed(project_id, task, "updated")
    try:
        await _maybe_auto_run_task(project_id, task, user_id)
    except SandboxPortPoolExhausted as exc:
        raise HTTPException(409, str(exc)) from exc
    return _task_payload(task)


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
async def list_agent_configs(
    project_id: int, user_id: str = Depends(get_current_user_id)
):
    _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    return [asdict(c) for c in store.list_agent_configs(project_id)]


@router.post("/projects/{project_id}/agent-configs")
async def create_agent_config(
    project_id: int,
    req: CreateAgentConfigRequest,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    agent_key = (
        req.agent_key.strip()
        if req.agent_key
        else f"agent_{int(datetime.now(timezone.utc).timestamp() * 1000)}"
    )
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
    store = get_agent_board_store()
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
    store = get_agent_board_store()
    if not store.delete_agent_config(config_id, project_id):
        raise HTTPException(404, "智能体配置不存在")
    return {"ok": True}


@router.get("/projects/{project_id}/published-apps")
async def list_project_published_apps(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    sessions = store.list_sessions(project_id)
    session_ids = {s.session_id for s in sessions}
    if not session_ids:
        return {"items": []}
    service = get_publish_service()
    items = await service.list_apps(user_id=user_id, session_ids=session_ids)
    return {"items": items}


# ── Project Export / Import ────────────────────────────────────────────────


@router.get("/projects/{project_id}/workspace-dirs")
async def list_workspace_dirs(
    project_id: int, parent: str = "/root", user_id: str = Depends(get_current_user_id)
):
    """列出指定容器路径下的子目录，供导出文件选择器逐级浏览。"""
    project = _get_project_or_404(project_id, user_id)
    user_home = _resolve_user_home(user_id)
    proj_resolved = _resolve_project_dir(project.dir_path, user_home).resolve()
    host_dir = _resolve_project_dir(parent, user_home)
    dirs: list[dict] = []
    if host_dir.is_dir():
        for child in sorted(host_dir.iterdir()):
            if not child.is_dir() or child.name.startswith("."):
                continue
            rel = child.resolve().relative_to(user_home.resolve())
            dirs.append(
                {
                    "name": child.name,
                    "path": f"/root/{rel}",
                    "is_project_root": child.resolve() == proj_resolved,
                }
            )
    return {"dirs": dirs, "parent": parent}


@router.get("/projects/{project_id}/export")
async def export_project(
    project_id: int,
    include_sessions: bool = True,
    workspace_paths: str = "",
    user_id: str = Depends(get_current_user_id),
):
    from starlette.responses import StreamingResponse as SSEResponse

    _get_project_or_404(project_id, user_id)
    paths_list = (
        [p.strip() for p in workspace_paths.split(",") if p.strip()]
        if workspace_paths
        else []
    )
    return SSEResponse(
        export_project_sse(
            engine=get_engine(),
            store=get_agent_board_store(),
            project_id=project_id,
            user_id=user_id,
            include_sessions=include_sessions,
            workspace_paths=paths_list,
            resolve_dir_path_fn=_resolve_user_home,
        ),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.get("/projects/export/download/{token}")
async def download_export(token: str):
    return build_download_response(token)


@router.get("/projects/check-path")
async def check_path_exists(
    path: str = "/root", user_id: str = Depends(get_current_user_id)
):
    """检查容器路径是否已存在。"""
    try:
        host_dir = _resolve_project_dir(path, _resolve_user_home(user_id))
        return {"exists": host_dir.exists(), "is_dir": host_dir.is_dir()}
    except HTTPException:
        return {"exists": False, "is_dir": False}


@router.post("/projects/import/preview")
async def preview_import(file: UploadFile):
    return preview_project_import(file)


@router.post("/projects/import")
async def do_import_project(
    file: UploadFile, request: Request, user_id: str = Depends(get_current_user_id)
):
    form = await request.form()
    dir_path = str(form.get("dir_path", "/root"))
    raw = str(form.get("workspace_dir_mapping", ""))
    ws_mapping = json.loads(raw) if raw else None
    return import_project(
        engine=get_engine(),
        store=get_agent_board_store(),
        file=file,
        dir_path=dir_path,
        user_id=user_id,
        resolve_dir_path_fn=_resolve_user_home,
        workspace_dir_mapping=ws_mapping,
    )
