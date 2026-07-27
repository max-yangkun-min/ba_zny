"""Routes for Agent Board."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import shlex
import shutil
from contextlib import suppress
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath, PureWindowsPath

from fastapi import APIRouter, Depends, HTTPException, Query, Request, UploadFile
from pydantic import BaseModel
from sqlalchemy.exc import IntegrityError
from starlette.datastructures import UploadFile as StarletteUploadFile

from blade_agent.host._engine_runtime import _resolve_user_home_host_path
from blade_agent.host.agent_board.models import (
    AgentBoardProject,
    AgentBoardTask,
    AgentBoardTaskStatus,
)
from blade_agent.host.agent_board.task_workspace import (
    TaskWorkspace,
    WorktreeChangesAtRisk,
    cleanup_orphan_task_worktrees,
    cleanup_session_worktree,
    cleanup_task_workspace,
    enrich_task_handoff,
    is_platform_session_worktree,
    preserve_session_worktree_changes,
    prepare_session_worktree,
    prepare_task_workspace,
    reopen_task_workspace,
    task_workspace_is_registered,
    validate_task_handoff,
)
from blade_agent.host.sessions import SessionStatus
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.bridge import create_socket_bridge, status_room
from blade_agent.services.sandbox_port_pool import SandboxPortPoolExhausted
from ._agent_board_bootstrap import resolve_bootstrap_model, start_project_bootstrap
from ._agent_board_messages import ProjectBootstrapOrigin, build_headless_message
from ._daemon_session_assets import materialize_daemon_session_assets
from ._agent_board_project_dir import rollback_project_directory
from ._agent_board_notify import notify_origin_session
from ._agent_board_project_fs import (
    delete_linked_sessions,
    validate_linked_session_id,
    validate_linked_sessions,
)
from ._agent_board_runtime import (
    HEADLESS_TASK_OUTPUT_SCHEMA,
    session_display_fields,
    sync_task_runtime_events,
    task_runtime_summary,
)
from ._agent_board_runtime_binding import (
    ProjectRuntime,
    bind_session_runtime_record,
    daemon_execute_command,
    daemon_request,
    default_project_runtime,
    project_runtime,
    session_runtime,
)
from ._agent_board_uploads import (
    PROJECT_UPLOAD_FORM_MAX_FILES,
    validate_project_content_path,
    validate_project_uploads,
    write_project_uploads,
)
from ._session_file_helpers import _normalize_upload_relative_path
from ._session_daemon_files import (
    daemon_rpc_file_size_limit,
    read_daemon_upload_content,
)
from ._git_url import git_repo_folder_name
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
    get_session_runtime_index,
    get_socketio_server,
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


def _root_visible_parts(workspace_path: str) -> list[str]:
    if workspace_path == "/root":
        return []
    if not workspace_path.startswith("/root/"):
        raise HTTPException(400, "路径必须以 /root 开头")
    rel = Path(workspace_path[len("/root/") :])
    parts = list(rel.parts)
    if any(part in ("..", "") for part in parts):
        raise HTTPException(403, "路径越界")
    return parts


def _resolve_dir_path(workspace_path: str, user_home: Path) -> Path:
    """Map /root/... to user_home/..., reject anything else."""
    parts = _root_visible_parts(workspace_path)
    if not parts:
        return user_home
    resolved = _resolve_visible_root(user_home, parts[0]).joinpath(*parts[1:]).resolve()
    if not resolved.is_relative_to(user_home.resolve()):
        raise HTTPException(403, "路径越界")
    return resolved


def _reject_platform_state_workspace(
    runtime: ProjectRuntime,
    workspace_path: str,
) -> None:
    """Keep project files separate from Blade's own runtime state."""
    if runtime.runtime_type == "daemon":
        path_type = (
            PureWindowsPath
            if (runtime.daemon_os or "").lower().startswith("windows")
            else PurePosixPath
        )
        home = path_type(runtime.home_path)
        candidate = path_type(workspace_path)
        if not candidate.is_absolute():
            candidate = home / candidate
        state_root = home / ".blade"
        try:
            candidate.relative_to(state_root)
        except ValueError:
            return
        raise HTTPException(422, "项目文件夹不能放在 Blade 平台状态目录中")

    assert runtime.host_home is not None
    candidate = _resolve_dir_path(workspace_path, runtime.host_home).resolve()
    state_root = (runtime.host_home / ".blade").resolve()
    try:
        candidate.relative_to(state_root)
    except ValueError:
        return
    raise HTTPException(422, "项目文件夹不能放在 Blade 平台状态目录中")


async def _canonical_daemon_directory(
    runtime: ProjectRuntime,
    workspace_path: str,
) -> str:
    """Resolve an existing daemon directory before persisting its identity."""
    result = await daemon_request(runtime, "path_info", {"path": workspace_path})
    if not isinstance(result, dict) or not result.get("exists"):
        raise HTTPException(404, "所选文件夹不存在")
    if not result.get("is_dir"):
        raise HTTPException(422, "所选路径不是文件夹")
    canonical_path = str(result.get("canonical_path") or "").strip()
    if not canonical_path:
        raise HTTPException(502, "本地运行时未返回文件夹的真实路径")
    _reject_platform_state_workspace(runtime, canonical_path)
    return canonical_path


def _get_project_or_404(project_id: int, user_id: str) -> AgentBoardProject:
    store = get_agent_board_store()
    project = store.get_for_user(project_id, user_id)
    if not project:
        raise HTTPException(404, "项目不存在")
    return project


async def _start_project_bootstrap(
    project: AgentBoardProject,
    user_id: str,
    uploaded_files: list[str] | None = None,
    has_include: bool = False,
    model: str | None = None,
    enable_thinking: bool | None = None,
    auto_name: bool = False,
    runtime: ProjectRuntime | None = None,
    origin: ProjectBootstrapOrigin = ProjectBootstrapOrigin.NEW,
    git_url: str = "",
) -> str:
    selected_runtime = runtime or default_project_runtime(user_id)

    def _bind(session_id: str) -> None:
        bind_session_runtime_record(session_id, selected_runtime)

    async def _prepare_runtime_assets(session_id: str) -> None:
        await materialize_daemon_session_assets(
            get_engine(),
            session_id,
            selected_runtime,
        )

    return await start_project_bootstrap(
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
        bind_runtime=_bind,
        workspace_path=project.workspace_path,
        materialize_workspace=selected_runtime.runtime_type != "daemon",
        prepare_runtime_assets=(
            _prepare_runtime_assets
            if selected_runtime.runtime_type == "daemon"
            else None
        ),
        origin=origin,
        git_url=git_url,
    )


def _resolve_project_root(
    project_id: int, user_id: str
) -> tuple[AgentBoardProject, Path, Path]:
    project = _get_project_or_404(project_id, user_id)
    user_home = _get_user_home_or_raise(user_id)
    project_root = _resolve_dir_path(project.workspace_path, user_home).resolve()
    return project, user_home, project_root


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

    # Porcelain status uses a leading space to represent an unchanged index.
    # Preserve leading whitespace and remove only line endings.
    stdout = stdout_bytes.decode(errors="replace").rstrip("\r\n")
    stderr = stderr_bytes.decode(errors="replace").strip()
    if check and proc.returncode != 0:
        raise HTTPException(400, stderr or stdout or f"Git 命令失败: {proc.returncode}")
    assert proc.returncode is not None  # always set after communicate()
    return proc.returncode, stdout, stderr


async def _is_git_worktree(project_root: Path) -> bool:
    """Check whether Git manages this directory, including from an ancestor."""
    code, output, _error = await _run_git(
        project_root,
        "rev-parse",
        "--is-inside-work-tree",
        check=False,
        timeout=5,
    )
    return code == 0 and output.strip() == "true"


def _parse_porcelain_status(
    output: str,
    *,
    path_prefix: str = "",
) -> list[dict[str, str]]:
    changes: list[dict[str, str]] = []
    normalized_prefix = path_prefix.replace("\\", "/").strip("/")
    nul_delimited = "\0" in output
    records = output.split("\0") if nul_delimited else output.splitlines()
    record_index = 0
    while record_index < len(records):
        line = records[record_index]
        record_index += 1
        if not line:
            continue
        xy = line[:2]
        raw_path = line[3:] if len(line) > 3 else ""
        if nul_delimited and ("R" in xy or "C" in xy):
            # With -z, rename/copy records contain the destination first and
            # the source as the following NUL-delimited field.
            record_index += 1
        elif " -> " in raw_path:
            raw_path = raw_path.split(" -> ", 1)[1]
        normalized_path = raw_path.replace("\\", "/")
        if normalized_prefix:
            prefix = f"{normalized_prefix}/"
            if not normalized_path.startswith(prefix):
                continue
            raw_path = normalized_path.removeprefix(prefix)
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


def _join_runtime_path(runtime: ProjectRuntime, parent: str, child: str) -> str:
    path_type = (
        PureWindowsPath
        if (runtime.daemon_os or "").lower().startswith("windows")
        else PurePosixPath
    )
    return str(path_type(parent) / child)


def _normalize_runtime_roots(
    runtime: ProjectRuntime,
    roots: list[object],
) -> list[str]:
    path_type = (
        PureWindowsPath
        if (runtime.daemon_os or "").lower().startswith("windows")
        else PurePosixPath
    )
    result: list[str] = []
    seen: set[str] = set()
    candidates = roots if runtime.runtime_type == "daemon" else [runtime.home_path]
    for value in candidates:
        path = str(value).strip()
        if not path or not path_type(path).is_absolute():
            continue
        normalized = str(path_type(path))
        key = normalized.lower() if path_type is PureWindowsPath else normalized
        if key not in seen:
            seen.add(key)
            result.append(normalized)
    return result


@router.get("/workspace-runtime")
async def get_workspace_runtime(
    user_id: str = Depends(get_current_user_id),
):
    runtime = default_project_runtime(user_id)
    browse_roots: list[object] = list(runtime.browse_roots)
    if runtime.runtime_type == "daemon":
        try:
            result = await daemon_request(runtime, "list_roots", {})
        except HTTPException as exc:
            if exc.status_code != 400 or str(exc.detail) != "unknown method":
                raise
            logger.info(
                "daemon does not support list_roots; using registered roots: id=%s",
                runtime.daemon_id,
            )
        else:
            if isinstance(result, list):
                browse_roots = result
    return {
        "runtime_type": runtime.runtime_type,
        "home_path": runtime.home_path,
        "os": runtime.daemon_os,
        "browse_roots": _normalize_runtime_roots(runtime, browse_roots),
    }


@router.get("/ls/{workspace_path:path}")
async def list_dir(
    workspace_path: str,
    user_id: str = Depends(get_current_user_id),
):
    """List directories (and files) under a path on the user's cloud PC."""
    runtime = default_project_runtime(user_id)
    if runtime.runtime_type == "daemon":
        result = await daemon_request(
            runtime,
            "list_dir",
            {"path": workspace_path or runtime.home_path},
        )
        items = result if isinstance(result, list) else []
        return [
            {
                "name": str(item.get("name") or ""),
                "path": _join_runtime_path(
                    runtime,
                    workspace_path or runtime.home_path,
                    str(item.get("name") or ""),
                ),
                "is_dir": bool(item.get("is_dir")),
            }
            for item in items
            if isinstance(item, dict) and str(item.get("name") or "") != ".git"
        ]
    assert runtime.host_home is not None
    resolved = _resolve_dir_path(workspace_path, runtime.host_home)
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
                    "path": _to_user_visible_path(child, runtime.host_home),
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
    runtime = default_project_runtime(user_id)
    if runtime.runtime_type == "daemon":
        result = await daemon_request(runtime, "path_info", {"path": path})
        return (
            {
                "exists": bool(result.get("exists")),
                "is_dir": bool(result.get("is_dir")),
            }
            if isinstance(result, dict)
            else {"exists": False, "is_dir": False}
        )
    assert runtime.host_home is not None
    resolved = _resolve_dir_path(path, runtime.host_home)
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


class CreateProjectFromSessionRequest(BaseModel):
    session_id: str
    path: str


class ImportLocalProjectRequest(BaseModel):
    workspace_path: str
    name: str = ""
    description: str = ""


class ImportGitProjectRequest(BaseModel):
    repo_url: str
    parent_path: str
    name: str = ""
    description: str = ""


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
    raise HTTPException(404, "当前会话尚未创建项目")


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
    runtime = default_project_runtime(user_id)
    store = get_agent_board_store()
    project_name = req.name.strip() or "新建项目"
    created_project_dir = False
    resolved: Path | None = None
    if req.create_mode == "local":
        if not req.source_path.strip():
            raise HTTPException(422, "请选择本地文件夹")
        workspace_path = req.source_path.strip()
        _reject_platform_state_workspace(runtime, workspace_path)
        if runtime.runtime_type == "daemon":
            workspace_path = await _canonical_daemon_directory(
                runtime,
                workspace_path,
            )
        else:
            assert runtime.host_home is not None
            resolved = _resolve_dir_path(workspace_path, runtime.host_home)
            if not resolved.is_dir():
                raise HTTPException(404, "所选文件夹不存在")
    else:
        readable_name = re.sub(r"[\\\\/]+", "-", project_name).strip(" .-")
        readable_name = re.sub(r"\s+", "-", readable_name) or "new-project"
        projects_path = _join_runtime_path(runtime, runtime.home_path, "projects")
        workspace_path = _join_runtime_path(
            runtime,
            projects_path,
            readable_name,
        )
        if runtime.runtime_type == "daemon":
            await daemon_request(
                runtime,
                "create_directory",
                {"path": projects_path},
            )
            projects_path = await _canonical_daemon_directory(
                runtime,
                projects_path,
            )
            workspace_path = _join_runtime_path(
                runtime,
                projects_path,
                readable_name,
            )
            path_info = await daemon_request(
                runtime, "path_info", {"path": workspace_path}
            )
            if isinstance(path_info, dict) and path_info.get("exists"):
                raise HTTPException(409, f"目标文件夹已存在：{workspace_path}")
            await daemon_request(
                runtime,
                "create_directory",
                {"path": workspace_path, "exclusive": True},
            )
        else:
            assert runtime.host_home is not None
            resolved = _resolve_dir_path(workspace_path, runtime.host_home)
            if resolved.exists():
                raise HTTPException(409, f"目标文件夹已存在：{workspace_path}")
            resolved.mkdir(parents=True)
        created_project_dir = True

    try:
        project = store.create(
            user_id=user_id,
            name=project_name,
            description=req.description,
            workspace_path=workspace_path,
            create_mode=req.create_mode,
            runtime_type=runtime.runtime_type,
            daemon_id=runtime.daemon_id,
        )
    except Exception as exc:
        if runtime.runtime_type == "daemon":
            if created_project_dir:
                try:
                    await daemon_request(
                        runtime, "remove_directory", {"path": workspace_path}
                    )
                except Exception:
                    logger.exception(
                        "failed to roll back daemon project directory: %s",
                        workspace_path,
                    )
        elif resolved is not None:
            rollback_project_directory(resolved, created=created_project_dir)
        if isinstance(exc, IntegrityError):
            raise HTTPException(
                409,
                "这个文件夹已经是一个软件工厂项目",
            ) from exc
        raise
    try:
        if runtime.runtime_type == "daemon":
            uploaded_files = []
            for upload in files:
                normalized = _normalize_upload_relative_path(upload.filename or "")
                if normalized is None:
                    await upload.close()
                    continue
                display_path, _relative_path = normalized
                validate_project_content_path(display_path)
                target = _join_runtime_path(runtime, workspace_path, display_path)
                try:
                    content, too_large = await read_daemon_upload_content(upload)
                    if too_large:
                        raise HTTPException(
                            413,
                            f"文件 {display_path} 超过 daemon 单文件 "
                            f"{daemon_rpc_file_size_limit() // (1024 * 1024)} MB 限制",
                        )
                    await daemon_request(
                        runtime,
                        "write_file",
                        {
                            "path": target,
                            "root": workspace_path,
                            "content_base64": base64.b64encode(content).decode("ascii"),
                        },
                    )
                    uploaded_files.append(display_path)
                finally:
                    await upload.close()
        else:
            assert resolved is not None
            uploaded_files = await write_project_uploads(resolved, files)

        # 模板/zip 是显式导入，直接解压到 Project.workspace_path。
        has_include = False
        if import_zip is not None:
            import io
            import zipfile

            if runtime.runtime_type == "daemon":
                zip_data, too_large = await read_daemon_upload_content(import_zip)
                if too_large:
                    raise HTTPException(
                        413,
                        "导入压缩包超过 daemon 单文件 "
                        f"{daemon_rpc_file_size_limit() // (1024 * 1024)} MB 限制",
                    )
            else:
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
                    if runtime.runtime_type == "daemon":
                        if info.file_size > daemon_rpc_file_size_limit():
                            raise HTTPException(
                                413,
                                f"压缩包内文件 {rel_path} 超过 daemon 单文件 "
                                f"{daemon_rpc_file_size_limit() // (1024 * 1024)} MB 限制",
                            )
                        target = _join_runtime_path(runtime, workspace_path, rel_path)
                        await daemon_request(
                            runtime,
                            "write_file",
                            {
                                "path": target,
                                "root": workspace_path,
                                "content_base64": base64.b64encode(
                                    zf.read(info)
                                ).decode("ascii"),
                            },
                        )
                    else:
                        assert resolved is not None
                        project_root = resolved.resolve()
                        dest = (project_root / rel_path).resolve()
                        if not dest.is_relative_to(project_root):
                            continue
                        validate_project_content_path(
                            dest.relative_to(project_root).as_posix()
                        )
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        dest.write_bytes(zf.read(info))
            has_include = True
        initialization_session_id = await _start_project_bootstrap(
            project,
            user_id,
            uploaded_files=uploaded_files,
            has_include=has_include,
            model=selected_model,
            enable_thinking=req.enable_thinking,
            auto_name=req.auto_name,
            runtime=runtime,
        )
    except Exception as exc:
        store.delete_for_user(project.id, user_id)
        if runtime.runtime_type == "daemon":
            if created_project_dir:
                try:
                    await daemon_request(
                        runtime, "remove_directory", {"path": workspace_path}
                    )
                except Exception:
                    logger.exception(
                        "failed to roll back daemon project directory: %s",
                        workspace_path,
                    )
        else:
            assert resolved is not None
            rollback_project_directory(resolved, created=created_project_dir)
        if isinstance(exc, SandboxPortPoolExhausted):
            raise HTTPException(409, str(exc)) from exc
        raise
    return {**asdict(project), "initialization_session_id": initialization_session_id}


def _workspace_change_entry(
    *,
    from_path: str,
    to_path: str,
    project: AgentBoardProject,
    files_copied: int,
) -> dict[str, object]:
    return {
        "from": from_path,
        "to": to_path,
        "copy_current_files": files_copied > 0,
        "source": "cli:blade",
        "project_id": project.id,
        "project_name": project.name,
        "files_copied": files_copied,
    }


def _copy_workspace_tree(source: Path, target: Path) -> int:
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(source, target, symlinks=True)
    return sum(1 for item in target.rglob("*") if item.is_file())


async def _notify_workspace_change(session_id: str, data: dict[str, object]) -> None:
    sio = get_socketio_server()
    await sio.emit(
        "turn:events",
        {
            "session_id": session_id,
            "events": [
                {
                    "type": "workspace:changed",
                    "payload": {
                        "loop_name": "root",
                        "function": {"name": "blade project create"},
                        "workspace_change": data,
                    },
                }
            ],
        },
        room=session_id,
    )
    await sio.emit(
        "workspace:files_changed",
        {"session_id": session_id, "file_path": str(data["to"])},
        room=session_id,
    )
    await sio.emit(
        "session:updated",
        {"session_id": session_id, "workspace_path": str(data["to"])},
        room=session_id,
    )
    runtime_binding = get_session_runtime_index().get(session_id)
    workspace = get_engine().get_session_sandbox(session_id)
    if (
        isinstance(workspace, Path)
        and (
            runtime_binding is None
            or runtime_binding.runtime_type != "daemon"
        )
    ):
        from blade_agent.server.workspace_watchers import (
            rebind_active_workspace_watcher,
        )

        await rebind_active_workspace_watcher(session_id, workspace)


@router.post("/projects/from-session")
async def create_project_from_session(
    req: CreateProjectFromSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    manager = engine.session_manager
    session = manager.index.get(req.session_id)
    if session is None or session.user_id != user_id:
        raise HTTPException(404, "会话不存在")
    store = get_agent_board_store()
    if store.get_by_session(req.session_id) is not None:
        raise HTTPException(409, "当前会话已经属于项目")

    runtime = session_runtime(req.session_id, user_id)
    from_path = manager.workspace_display_path(req.session_id)
    old_workspace_path = session.workspace_path
    target_path = req.path.strip()
    if not target_path:
        raise HTTPException(422, "项目路径不能为空")
    target_root: Path | None = None
    if runtime.runtime_type == "daemon":
        path_type = (
            PureWindowsPath
            if (runtime.daemon_os or "").lower().startswith("windows")
            else PurePosixPath
        )
        normalized_target = str(path_type(target_path))
        same_path = normalized_target == str(path_type(from_path))
        project_name = path_type(normalized_target).name
        if not same_path:
            canonical_parent = await _canonical_daemon_directory(
                runtime,
                str(path_type(normalized_target).parent),
            )
            normalized_target = str(path_type(canonical_parent) / project_name)
    else:
        assert runtime.host_home is not None
        current_root = manager.sandbox_workspace_for_session(req.session_id).resolve()
        target_root = _resolve_dir_path(target_path, runtime.host_home).resolve()
        normalized_target = _to_user_visible_path(target_root, runtime.host_home)
        same_path = target_root == current_root
        project_name = target_root.name
    _reject_platform_state_workspace(runtime, normalized_target)
    created_target = False
    project: AgentBoardProject | None = None
    try:
        if runtime.runtime_type == "daemon":
            if same_path:
                await daemon_request(runtime, "list_dir", {"path": normalized_target})
                files_copied = 0
            else:
                copied = await daemon_request(
                    runtime,
                    "copy_directory",
                    {"source": from_path, "target": normalized_target},
                )
                created_target = True
                files_copied = (
                    int(copied.get("files_copied") or 0)
                    if isinstance(copied, dict)
                    else 0
                )
        else:
            assert target_root is not None
            if same_path:
                if not target_root.is_dir():
                    raise HTTPException(404, "当前工作目录不存在")
            else:
                if target_root.is_relative_to(current_root):
                    raise HTTPException(
                        422,
                        "项目文件夹不能创建在当前工作目录内部，请选择同级或其他文件夹",
                    )
                if target_root.exists():
                    raise HTTPException(409, f"目标文件夹已存在：{target_path}")
                created_target = True
                files_copied = await asyncio.to_thread(
                    _copy_workspace_tree,
                    current_root,
                    target_root,
                )
            if same_path:
                files_copied = 0
        project = store.create(
            user_id=user_id,
            name=project_name or session.intent or "新建项目",
            description=session.intent or "",
            workspace_path=normalized_target,
            create_mode="local",
            runtime_type=runtime.runtime_type,
            daemon_id=runtime.daemon_id,
        )
        store.add_session(
            project_id=project.id,
            session_id=req.session_id,
            session_type="conversation",
            label=session.intent or project.name,
            solution_id=session.solution_id or "",
            biz_role_id=session.biz_role_id or "",
        )
        manager.clear_standalone_workspace_path(req.session_id)
        change = _workspace_change_entry(
            from_path=from_path,
            to_path=normalized_target,
            project=project,
            files_copied=files_copied,
        )
        manager.history_store(req.session_id).append(
            {"kind": "workspace_change", "loop_name": "root", "data": change}
        )
    except Exception as exc:
        if project is not None:
            store.delete_for_user(project.id, user_id)
        manager.index.update_workspace_path(req.session_id, old_workspace_path)
        if created_target:
            if runtime.runtime_type == "daemon":
                try:
                    await daemon_request(
                        runtime,
                        "remove_directory",
                        {"path": normalized_target},
                    )
                except Exception:
                    logger.exception(
                        "failed to roll back daemon project directory: %s",
                        normalized_target,
                    )
            else:
                assert target_root is not None
                rollback_project_directory(target_root, created=True)
        if isinstance(exc, IntegrityError):
            raise HTTPException(
                409,
                "这个文件夹已经是一个软件工厂项目",
            ) from exc
        raise
    try:
        await _notify_workspace_change(req.session_id, change)
    except Exception:
        logger.exception(
            "workspace change notification failed after project creation: session=%s project=%s",
            req.session_id,
            project.id,
        )
    return {**asdict(project), "files_copied": files_copied}


async def _create_imported_project(
    *,
    user_id: str,
    workspace_path: str,
    name: str,
    description: str,
    runtime: ProjectRuntime,
    origin: ProjectBootstrapOrigin,
    git_url: str = "",
) -> dict[str, object]:
    store = get_agent_board_store()
    try:
        project = store.create(
            user_id=user_id,
            name=name,
            description=description,
            workspace_path=workspace_path,
            create_mode="local",
            runtime_type=runtime.runtime_type,
            daemon_id=runtime.daemon_id,
        )
    except IntegrityError as exc:
        raise HTTPException(
            409,
            "这个文件夹已经是一个软件工厂项目",
        ) from exc
    try:
        session_id = await _start_project_bootstrap(
            project,
            user_id,
            runtime=runtime,
            origin=origin,
            git_url=git_url,
        )
    except Exception:
        store.delete_for_user(project.id, user_id)
        raise
    return {**asdict(project), "initialization_session_id": session_id}


@router.post("/projects/import-local")
async def import_local_project(
    req: ImportLocalProjectRequest,
    user_id: str = Depends(get_current_user_id),
):
    runtime = default_project_runtime(user_id)
    path = req.workspace_path.strip()
    _reject_platform_state_workspace(runtime, path)
    if runtime.runtime_type == "daemon":
        normalized = await _canonical_daemon_directory(runtime, path)
        path_type = (
            PureWindowsPath
            if (runtime.daemon_os or "").lower().startswith("windows")
            else PurePosixPath
        )
        folder_name = path_type(normalized).name
    else:
        assert runtime.host_home is not None
        resolved = _resolve_dir_path(path, runtime.host_home)
        if not resolved.is_dir():
            raise HTTPException(404, "所选文件夹不存在")
        normalized = _to_user_visible_path(resolved, runtime.host_home)
        folder_name = resolved.name
    return await _create_imported_project(
        user_id=user_id,
        workspace_path=normalized,
        name=req.name.strip() or folder_name or "导入项目",
        description=req.description.strip(),
        runtime=runtime,
        origin=ProjectBootstrapOrigin.LOCAL,
    )


@router.post("/projects/import-git")
async def import_git_project(
    req: ImportGitProjectRequest,
    user_id: str = Depends(get_current_user_id),
):
    repo_url = req.repo_url.strip()
    if not repo_url:
        raise HTTPException(422, "Git 地址不能为空")
    folder_name = git_repo_folder_name(repo_url)
    if not folder_name or folder_name in {".", ".."}:
        raise HTTPException(422, "无法从 Git 地址识别项目文件夹名称")
    runtime = default_project_runtime(user_id)
    parent_path = req.parent_path.strip()
    _reject_platform_state_workspace(runtime, parent_path)
    if runtime.runtime_type == "daemon":
        parent_path = await _canonical_daemon_directory(runtime, parent_path)
        target_workspace_path = _join_runtime_path(runtime, parent_path, folder_name)
        _reject_platform_state_workspace(runtime, target_workspace_path)
        target_path = target_workspace_path
        try:
            await daemon_request(
                runtime,
                "create_directory",
                {"path": target_path, "exclusive": True},
            )
        except HTTPException as exc:
            raise HTTPException(409, f"目标文件夹已存在：{folder_name}") from exc
        windows = (runtime.daemon_os or "").lower().startswith("windows")

        def _quote(value: str) -> str:
            return (
                "'" + value.replace("'", "''") + "'" if windows else shlex.quote(value)
            )

        try:
            result = await daemon_execute_command(
                runtime,
                command=f"git clone -- {_quote(repo_url)} .",
                cwd=target_path,
                timeout=600,
            )
            if not isinstance(result, dict) or int(result.get("exit_code", 1)) != 0:
                detail = (
                    str(result.get("output") or "Git clone 失败")
                    if isinstance(result, dict)
                    else "Git clone 失败"
                )
                raise HTTPException(400, detail)
            return await _create_imported_project(
                user_id=user_id,
                workspace_path=target_path,
                name=req.name.strip() or folder_name,
                description=req.description.strip(),
                runtime=runtime,
                origin=ProjectBootstrapOrigin.GIT,
                git_url=repo_url,
            )
        except Exception:
            try:
                await daemon_request(
                    runtime,
                    "remove_directory",
                    {"path": target_path},
                )
            except Exception:
                logger.exception("failed to clean daemon clone target: %s", target_path)
            raise

    assert runtime.host_home is not None
    target_workspace_path = _join_runtime_path(runtime, parent_path, folder_name)
    _reject_platform_state_workspace(runtime, target_workspace_path)
    parent = _resolve_dir_path(parent_path, runtime.host_home)
    if not parent.is_dir():
        raise HTTPException(404, "存放文件夹不存在")
    target = parent / folder_name
    try:
        target.mkdir()
    except FileExistsError:
        raise HTTPException(409, f"目标文件夹已存在：{folder_name}")
    try:
        await _run_git(target, "clone", "--", repo_url, ".", timeout=600)
        normalized = _to_user_visible_path(target, runtime.host_home)
        return await _create_imported_project(
            user_id=user_id,
            workspace_path=normalized,
            name=req.name.strip() or folder_name,
            description=req.description.strip(),
            runtime=runtime,
            origin=ProjectBootstrapOrigin.GIT,
            git_url=repo_url,
        )
    except Exception:
        if target.exists():
            rollback_project_directory(target, created=True)
        raise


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


_BUSY_SESSION_STATUSES = {"running", "streaming"}


def _reject_busy_sessions(session_ids: list[str]) -> None:
    """智能体还在跑时不能删工作区：它随时可能写入，删了就找不回来。"""
    index = get_engine().session_manager.index
    for session_id in session_ids:
        session = index.get(session_id)
        if session is not None and session.status.value in _BUSY_SESSION_STATUSES:
            raise HTTPException(409, "这个对话还在运行，请先停止它再删除。")


def _linked_session_workspace_paths(project_id: int, store) -> list[str]:
    """Collect explicit workspace paths of linked sessions before they are deleted."""
    index = get_engine().session_manager.index
    paths: list[str] = []
    for linked_session in store.list_sessions(project_id):
        session = index.get(linked_session.session_id)
        if session is not None and session.workspace_path:
            paths.append(session.workspace_path)
    return paths


async def _cleanup_session_worktrees(
    project,
    workspace_paths: list[str],
    user_id: str,
) -> None:
    if not workspace_paths:
        return
    runtime = project_runtime(project.id, user_id)
    if runtime.runtime_type == "daemon" or runtime.host_home is None:
        return
    project_root = _resolve_dir_path(project.workspace_path, runtime.host_home).resolve()
    # 先把所有工作区的未提交修改都保存下来，任何一个救不回来就整体中止，
    # 避免删了一半之后再报错，留下指向已删目录的会话。
    for workspace_path in workspace_paths:
        try:
            await asyncio.to_thread(
                preserve_session_worktree_changes,
                workspace_path,
                project_id=project.id,
                user_home=runtime.host_home,
            )
        except WorktreeChangesAtRisk as exc:
            raise HTTPException(409, str(exc)) from exc
    for workspace_path in workspace_paths:
        removed = await asyncio.to_thread(
            cleanup_session_worktree,
            workspace_path,
            project_id=project.id,
            project_workspace=project_root,
            user_home=runtime.host_home,
        )
        if not removed and is_platform_session_worktree(
            workspace_path, project_id=project.id
        ):
            # 项目仓库已经不是有效的 Git 仓库，工作区清不掉；此时继续删记录
            # 只会留下产品里再也看不到的目录，所以直接中止。
            raise HTTPException(
                409,
                "项目的 Git 仓库已经不可用，无法清理这个对话的独立工作区，"
                "请先修复项目仓库再重试。",
            )


@router.delete("/projects/{project_id}")
async def delete_project(project_id: int, user_id: str = Depends(get_current_user_id)):
    store = get_agent_board_store()
    project = store.get_for_user(project_id, user_id)
    if not project:
        raise HTTPException(404, "项目不存在")
    user_home = _get_user_home_or_raise(user_id)
    validate_linked_sessions(project.id, store, get_engine(), user_id)
    _reject_busy_sessions(
        [linked.session_id for linked in store.list_sessions(project.id)]
    )
    session_workspace_paths = _linked_session_workspace_paths(project.id, store)
    # 先清理独立工作区：其中任何一个还有救不回来的修改，整个删除都应该中止，
    # 此时项目和会话都还完整。
    await _cleanup_session_worktrees(project, session_workspace_paths, user_id)
    try:
        await delete_linked_sessions(project.id, store, get_engine(), user_id, user_home)
    except HTTPException:
        # 工作区已经删了但会话没删掉时，把这些会话的路径清空，让它们回落到
        # 项目文件夹，而不是继续指向已经不存在的目录。
        for linked in store.list_sessions(project.id):
            with suppress(Exception):
                get_engine().session_manager.clear_standalone_workspace_path(
                    linked.session_id
                )
                get_engine().rebind_session_workspace(linked.session_id)
        raise
    for task in store.list_tasks(project.id):
        try:
            workspace = TaskWorkspace.from_json(task.execution_json)
        except (TypeError, ValueError, json.JSONDecodeError):
            logger.warning(
                "ignore invalid task workspace while deleting project: task=%s",
                task.id,
            )
            continue
        cleanup_task_workspace(workspace, user_home=user_home)
    store.delete_for_user(project_id, user_id)
    return {"ok": True}


# ── project sessions ────────────────────────────────────────────────────────


@router.get("/drafts")
async def list_factory_drafts(user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    store = get_agent_board_store()
    sessions = engine.list_sessions(user_id=user_id, solution_id=APP_DEV_SOLUTION_ID)
    return [
        {
            "session_id": session.id,
            "session_type": "draft",
            "label": (session.intent or "").strip() or "未命名草稿",
            "biz_role_id": session.biz_role_id or APP_DEV_DEFAULT_ROLE_ID,
            "created_at": (session.updated_at or session.created_at).isoformat(),
        }
        for session in sessions
        if not session.is_headless
        and store.get_by_session_for_user(session.id, user_id) is None
    ]


class RegisterSessionRequest(BaseModel):
    session_id: str
    session_type: str  # "requirements" | "ui_design" | "coding"
    label: str = ""
    solution_id: str = ""
    biz_role_id: str = ""
    workspace_mode: str = "shared_workspace"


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
        workspace_path = linked_session.workspace_path if linked_session else None
        data["workspace_mode"] = (
            "git_worktree"
            if workspace_path
            and workspace_path.startswith(
                f"/root/.blade/worktrees/{project_id}/sessions/"
            )
            else "shared_workspace"
        )
        result.append(data)
    return result


@router.post("/projects/{project_id}/sessions")
async def register_project_session(
    project_id: int,
    req: RegisterSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    project = _get_project_or_404(project_id, user_id)
    session_id = validate_linked_session_id(req.session_id)
    linked_session = get_engine().session_manager.index.get(session_id)
    if linked_session is None:
        raise HTTPException(404, "会话不存在")
    if linked_session.user_id != user_id:
        raise HTTPException(403, "会话不属于当前用户")
    if linked_session.status.value in {"running", "streaming"}:
        raise HTTPException(409, "会话正在运行，暂时不能加入软件工厂项目")
    project_execution = project_runtime(project.id, user_id)
    session_execution = session_runtime(session_id, user_id)
    if (
        project_execution.runtime_type != session_execution.runtime_type
        or project_execution.daemon_id != session_execution.daemon_id
    ):
        raise HTTPException(409, "这个对话与项目不在同一个运行环境，不能加入")
    store = get_agent_board_store()
    existing_project = store.get_by_session(session_id)
    if existing_project is not None:
        raise HTTPException(409, "会话已经加入其他软件工厂项目")
    workspace_mode = req.workspace_mode.strip() or "shared_workspace"
    if workspace_mode not in {"shared_workspace", "git_worktree"}:
        raise HTTPException(422, "不支持的工作空间方式")
    old_workspace_path = linked_session.workspace_path
    from_path = get_engine().session_manager.workspace_display_path(session_id)
    session_workspace: TaskWorkspace | None = None
    if workspace_mode == "git_worktree":
        if project_execution.runtime_type == "daemon":
            raise HTTPException(422, "当前运行环境暂不支持独立工作区")
        assert project_execution.host_home is not None
        project_root = _resolve_dir_path(
            project.workspace_path, project_execution.host_home
        ).resolve()
        try:
            session_workspace = await asyncio.to_thread(
                prepare_session_worktree,
                user_home=project_execution.host_home,
                project_workspace=project_root,
                visible_project_workspace=project.workspace_path,
                project_id=project.id,
                session_id=session_id,
            )
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from exc
    try:
        session = store.add_session(
            project_id,
            session_id,
            req.session_type,
            req.label,
            req.solution_id,
            req.biz_role_id,
        )
    except Exception as exc:
        # 任何入库失败都要回收刚创建的独立工作区，否则重试一次泄漏一个。
        if session_workspace is not None and project_execution.host_home is not None:
            with suppress(WorktreeChangesAtRisk):
                await asyncio.to_thread(
                    cleanup_session_worktree,
                    session_workspace.workspace_path,
                    project_id=project.id,
                    project_workspace=project_root,
                    user_home=project_execution.host_home,
                )
        if isinstance(exc, IntegrityError):
            raise HTTPException(409, "会话已经加入其他软件工厂项目") from exc
        logger.exception("failed to register project session: %s", session_id)
        raise HTTPException(500, "加入项目失败") from exc
    engine = get_engine()
    try:
        if session_workspace is None:
            engine.session_manager.clear_standalone_workspace_path(session_id)
            target_workspace_path = project.workspace_path
        else:
            engine.session_manager.index.update_workspace_path(
                session_id, session_workspace.workspace_path
            )
            target_workspace_path = session_workspace.workspace_path
        engine.rebind_session_workspace(session_id)
        change = _workspace_change_entry(
            from_path=from_path,
            to_path=target_workspace_path,
            project=project,
            files_copied=0,
        )
        engine.session_manager.history_store(session_id).append(
            {"kind": "workspace_change", "loop_name": "root", "data": change}
        )
    except Exception:
        store.remove_session(project_id, session_id)
        engine.session_manager.index.update_workspace_path(
            session_id,
            old_workspace_path,
        )
        engine.rebind_session_workspace(session_id)
        if session_workspace is not None and project_execution.host_home is not None:
            project_root = _resolve_dir_path(
                project.workspace_path, project_execution.host_home
            ).resolve()
            with suppress(WorktreeChangesAtRisk):
                await asyncio.to_thread(
                    cleanup_session_worktree,
                    session_workspace.workspace_path,
                    project_id=project.id,
                    project_workspace=project_root,
                    user_home=project_execution.host_home,
                )
        raise
    try:
        await _notify_workspace_change(session_id, change)
    except Exception:
        logger.exception(
            "workspace change notification failed after attaching session: "
            "session=%s project=%s",
            session_id,
            project_id,
        )
    return {**asdict(session), "workspace_mode": workspace_mode}


@router.delete("/projects/{project_id}/sessions/{session_id}")
async def remove_project_session(
    project_id: int,
    session_id: str,
    user_id: str = Depends(get_current_user_id),
):
    project = _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    engine = get_engine()
    linked_session = engine.session_manager.index.get(session_id)
    workspace_path = linked_session.workspace_path if linked_session else None
    linked_record = next(
        (item for item in store.list_sessions(project_id) if item.session_id == session_id),
        None,
    )
    if linked_record is None:
        raise HTTPException(404, "会话不存在")
    _reject_busy_sessions([session_id])
    # 先清理独立工作区：修改救不回来时直接 409，关联关系保持不变。
    await _cleanup_session_worktrees(
        project,
        [workspace_path] if workspace_path else [],
        user_id,
    )
    if not store.remove_session(project_id, session_id):
        raise HTTPException(404, "会话不存在")
    # 删除对话本身，项目文件夹里的文件保持不变。
    try:
        await engine.delete_session_async(session_id)
    except Exception as exc:
        logger.exception("failed to delete project conversation: %s", session_id)
        # 会话没删掉就把它放回项目里，否则它会变成一个指向已删工作区、
        # 在产品里既打不开也重试不了的孤儿草稿。
        with suppress(Exception):
            store.add_session(
                project_id=project_id,
                session_id=session_id,
                session_type=linked_record.session_type,
                label=linked_record.label,
                solution_id=linked_record.solution_id,
                biz_role_id=linked_record.biz_role_id,
            )
            engine.session_manager.clear_standalone_workspace_path(session_id)
            engine.rebind_session_workspace(session_id)
        raise HTTPException(500, "删除对话失败") from exc
    return {"ok": True}


# ── board task auto-run ────────────────────────────────────────────────────


_AUTO_RUN_STATUSES = {AgentBoardTaskStatus.TODO}


async def _run_task_headless(
    *,
    project_id: int,
    task: AgentBoardTask,
    message: str,
    session_id: str,
    prepared_workspace: TaskWorkspace | None = None,
    reset_on_prepare_failure: bool = False,
    initialize_solution: bool = False,
) -> None:
    engine = get_engine()
    sio = get_socketio_server()
    bridge = create_socket_bridge(sio, engine, session_id)

    async def _run_auto_task() -> None:
        workspace_prepared = prepared_workspace is not None
        task_workspace = prepared_workspace
        user_home: Path | None = None
        handoff_ready = False
        try:
            store = get_agent_board_store()
            project = store.get(project_id)
            if project is None:
                raise RuntimeError("看板项目不存在")
            runtime = project_runtime(project.id, project.user_id)
            if runtime.runtime_type == "sandbox":
                user_home = runtime.host_home
            if task_workspace is None:
                if runtime.runtime_type == "daemon":
                    task_workspace = TaskWorkspace(
                        mode="shared_workspace",
                        workspace_path=project.workspace_path,
                        serial_reason="daemon_runtime",
                        project_workspace_path=project.workspace_path,
                    )
                else:
                    assert user_home is not None
                    project_root = _resolve_dir_path(
                        project.workspace_path, user_home
                    ).resolve()
                    task_workspace = await asyncio.to_thread(
                        prepare_task_workspace,
                        user_home=user_home,
                        project_workspace=project_root,
                        visible_project_workspace=project.workspace_path,
                        project_id=project.id,
                        task_id=task.id,
                    )
                store.update_task(
                    task.id,
                    project_id,
                    execution_json=task_workspace.to_json(),
                )
                workspace_prepared = True

            engine.rebind_session_workspace(session_id)
            if initialize_solution:
                if runtime.runtime_type == "daemon":
                    await materialize_daemon_session_assets(
                        engine,
                        session_id,
                        runtime,
                    )
                else:
                    await engine.run_deferred_solution_init(session_id)

            async def _validate_submit(_arguments, _context):  # noqa: ANN001
                assert task_workspace is not None
                return await asyncio.to_thread(
                    validate_task_handoff, task_workspace, user_home=user_home
                )

            async def _chat():
                return await engine.chat(
                    session_id,
                    message,
                    headless=True,
                    event_handler=bridge,
                    output_schema=HEADLESS_TASK_OUTPUT_SCHEMA,
                    submit_result_validator=_validate_submit,
                )

            chat_result = await _chat()
            structured_result = chat_result.structured_result or {}
            handoff_ready = (
                chat_result.finish_reason == "terminal_tool"
                and chat_result.status == "completed"
                and not str(structured_result.get("err_msg") or "").strip()
            )
            if handoff_ready:
                task_workspace = await asyncio.to_thread(
                    enrich_task_handoff, task_workspace, user_home=user_home
                )
                store.update_task(
                    task.id,
                    project_id,
                    execution_json=task_workspace.to_json(),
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
            if handoff_ready and task_workspace is not None and user_home is not None:
                try:
                    await engine.stop_all_background_tasks(session_id)
                    await asyncio.to_thread(
                        cleanup_task_workspace,
                        task_workspace,
                        user_home=user_home,
                    )
                except Exception:
                    logger.exception(
                        "[agent-board] cleanup task worktree failed: task=%d",
                        task.id,
                    )
            get_background_sessions().pop(session_id, None)
            store = get_agent_board_store()
            updated_task = store.get_task(task.id, project_id)
            if updated_task is not None:
                sync_task_runtime_events(updated_task)
                if not workspace_prepared and reset_on_prepare_failure:
                    store.remove_session(project_id, session_id)
                    updated_task = store.update_task(
                        updated_task.id,
                        project_id,
                        session_id=None,
                    )
                if updated_task is not None:
                    if updated_task.status == AgentBoardTaskStatus.RUNNING:
                        updated_task = store.update_task(
                            updated_task.id,
                            project_id,
                            status=(
                                AgentBoardTaskStatus.REVIEW
                                if workspace_prepared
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


async def recover_agent_board_task_workspaces() -> dict[str, int]:
    """Resume registered task worktrees and reclaim stale ones after restart."""
    store = get_agent_board_store()
    engine = get_engine()
    resumed = 0
    cleaned = 0
    reconciled = 0

    def reconcile_running_task(task: AgentBoardTask, project_id: int) -> bool:
        if task.status != AgentBoardTaskStatus.RUNNING:
            return False
        if task.session_id:
            session = engine.session_manager.index.get(task.session_id)
            if session is not None:
                engine.session_manager.index.update_status(
                    task.session_id,
                    SessionStatus.INTERRUPTED,
                )
        store.update_task(
            task.id,
            project_id,
            status=AgentBoardTaskStatus.REVIEW,
        )
        return True

    for project in store.list_all_projects():
        binding = store.get_runtime(project.id)
        if binding is not None and binding.runtime_type == "daemon":
            for task in store.list_tasks(project.id):
                if reconcile_running_task(task, project.id):
                    reconciled += 1
            continue
        try:
            runtime = project_runtime(project.id, project.user_id)
        except Exception:
            logger.exception(
                "[agent-board] skip workspace recovery for project=%d",
                project.id,
            )
            continue
        assert runtime.host_home is not None
        user_home = runtime.host_home
        known_worktree_roots: set[str] = set()
        for task in store.list_tasks(project.id):
            try:
                workspace = TaskWorkspace.from_json(task.execution_json)
            except (TypeError, ValueError, json.JSONDecodeError):
                continue
            if workspace.mode == "shared_workspace":
                if reconcile_running_task(task, project.id):
                    reconciled += 1
                continue
            if workspace.mode != "git_worktree" or not workspace.worktree_root:
                continue
            known_worktree_roots.add(workspace.worktree_root)
            registered = await asyncio.to_thread(
                task_workspace_is_registered,
                workspace,
                user_home=user_home,
            )
            session = (
                engine.session_manager.index.get(task.session_id)
                if task.session_id
                else None
            )
            session_is_active = bool(
                session
                and session.status.value
                in {"created", "running", "streaming", "waiting_for_input"}
            )
            if (
                task.status == AgentBoardTaskStatus.RUNNING
                and task.session_id
                and session_is_active
                and registered
            ):
                await _run_task_headless(
                    project_id=project.id,
                    task=task,
                    message=(
                        "服务刚刚恢复。请从当前任务历史和工作目录继续未完成的工作，"
                        "完成验证与 Git 提交后调用 submit_result。"
                    ),
                    session_id=task.session_id,
                    prepared_workspace=workspace,
                )
                resumed += 1
                continue
            if registered and task.status == AgentBoardTaskStatus.REVIEW:
                continue
            if (
                registered
                and task.status == AgentBoardTaskStatus.RUNNING
                and session is not None
                and not session_is_active
            ):
                store.update_task(
                    task.id,
                    project.id,
                    status=AgentBoardTaskStatus.REVIEW,
                )
                continue
            await asyncio.to_thread(
                cleanup_task_workspace,
                workspace,
                user_home=user_home,
            )
            cleaned += 1
        cleaned += await asyncio.to_thread(
            cleanup_orphan_task_worktrees,
            user_home=user_home,
            project_id=project.id,
            known_worktree_roots=known_worktree_roots,
        )
    return {
        "resumed": resumed,
        "cleaned": cleaned,
        "reconciled": reconciled,
    }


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
    engine = get_engine()
    solution_id, biz_role_id = _task_execution_solution(task)
    runtime = project_runtime(project_id, user_id)

    def _bind_runtime(session_id: str, _workspace: Path) -> None:
        bind_session_runtime_record(session_id, runtime)

    session_id = engine.create_session(
        intent=f"看板任务 - {task.title}",
        user_id=user_id,
        solution_id=solution_id,
        biz_role_id=biz_role_id,
        model=resolve_bootstrap_model(user_id),
        is_headless=True,
        pre_init_hook=_ensure_user_sandbox_ports,
        pre_workspace_hook=_bind_runtime,
        workspace_path=project.workspace_path,
        materialize_workspace=runtime.runtime_type != "daemon",
        defer_solution_init=True,
    )
    logger.info("[agent-board] auto-run: task=%d session=%s", task.id, session_id)
    store.update_task(
        task.id,
        project_id,
        status=AgentBoardTaskStatus.RUNNING,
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
    engine.session_manager.clear_standalone_workspace_path(session_id)
    await _run_task_headless(
        project_id=project_id,
        task=task,
        message=build_headless_message(project, task),
        session_id=session_id,
        reset_on_prepare_failure=True,
        initialize_solution=True,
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


def _require_project_session(session_id: str, project_id: int, user_id: str) -> None:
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
    comment = req.message.strip()
    if not comment:
        raise HTTPException(400, "返工说明不能为空")
    store = get_agent_board_store()
    task = store.get_task(task_id, project_id)
    if not task or not task.session_id:
        raise HTTPException(400, "这个卡片还没有关联任务会话")
    if _is_session_running(task.session_id):
        raise HTTPException(409, "任务会话正在运行，不能发起返工")
    prepared_workspace: TaskWorkspace | None = None
    try:
        candidate = TaskWorkspace.from_json(task.execution_json)
        user_home = _get_user_home_or_raise(project.user_id)
        if candidate.mode == "shared_workspace":
            prepared_workspace = candidate
        elif await asyncio.to_thread(
            task_workspace_is_registered,
            candidate,
            user_home=user_home,
        ):
            prepared_workspace = candidate
        elif candidate.mode == "git_worktree":
            prepared_workspace = await asyncio.to_thread(
                reopen_task_workspace,
                candidate,
                user_home=user_home,
            )
    except (TypeError, ValueError, json.JSONDecodeError):
        prepared_workspace = None
    except RuntimeError as exc:
        raise HTTPException(409, str(exc)) from exc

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
        prepared_workspace=prepared_workspace,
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
    origin_session_id: str | None = None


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
    _get_project_or_404(project_id, user_id)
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
    _get_project_or_404(project_id, user_id)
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
    if "origin_session_id" in payload:
        origin_session_id = (req.origin_session_id or "").strip()
        if origin_session_id:
            _require_project_session(origin_session_id, project_id, user_id)
            updates["origin_session_id"] = origin_session_id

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
    proj_resolved = _resolve_project_dir(project.workspace_path, user_home).resolve()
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
    runtime = project_runtime(project_id, user_id)
    if runtime.runtime_type == "daemon":
        raise HTTPException(
            409,
            "当前桌面项目暂不支持直接导出，请先在桌面环境中打包项目文件",
        )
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
    workspace_path = str(form.get("workspace_path", "/root"))
    raw = str(form.get("workspace_dir_mapping", ""))
    ws_mapping = json.loads(raw) if raw else None
    return import_project(
        engine=get_engine(),
        store=get_agent_board_store(),
        file=file,
        workspace_path=workspace_path,
        user_id=user_id,
        resolve_dir_path_fn=_resolve_user_home,
        workspace_dir_mapping=ws_mapping,
    )
