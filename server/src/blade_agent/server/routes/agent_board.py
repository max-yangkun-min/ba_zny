"""Routes for Agent Board."""

from __future__ import annotations

import asyncio
import functools
import json
import logging
import os
import shutil
import threading
import uuid
from contextlib import suppress
from dataclasses import asdict, replace
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request, UploadFile
from pydantic import BaseModel, Field, TypeAdapter, ValidationError
from sqlalchemy.exc import IntegrityError
from starlette.datastructures import UploadFile as StarletteUploadFile

from blade_agent.host.db import get_host_id
from blade_agent.host._async_io import run_sync_cancellation_safe
from blade_agent.host.agent_board.models import (
    AgentBoardProject,
    AgentBoardTask,
    AgentBoardTaskStatus,
)
from blade_agent.host.agent_board.task_workspace import TaskWorkspace
from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    SessionSolutionIdentity,
    SolutionNotFound,
    SolutionSourceFilter,
)
from blade_agent.server.socket_schemas import SkillRef
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.bridge import (
    broadcast_session_created,
    broadcast_user_session_created,
)
from blade_agent.services.sandbox_port_pool import SandboxPortPoolExhausted
from ._agent_board_bootstrap import (
    UNNAMED_TITLE,
    resolve_bootstrap_model,
    start_project_bootstrap,
)
from ._agent_board_messages import ProjectBootstrapOrigin
from ._agent_board_project_dir import rollback_project_directory
from ._agent_board_projection import (
    emit_board_task_changed,
    task_payload as _task_payload,
    task_payloads as _task_payloads,
)
from ._agent_board_task_runs import cleanup_board_workspace, dispatch_task, stop_task_run
from ._agent_board_project_fs import (
    delete_linked_sessions,
    reject_board_task_session_deletion,
    validate_linked_session_id,
    validate_linked_sessions,
)
from ._agent_board_runtime import (
    sync_task_runtime_events,
)
from ._agent_board_runtime_binding import (
    ProjectRuntime,
    default_project_runtime,
    project_runtime,
    session_runtime,
)
from ._agent_board_uploads import (
    PROJECT_UPLOAD_FORM_MAX_FILES,
    validate_project_content_path,
    validate_project_uploads,
    write_project_uploads_sync,
)
from ._agent_board_workspace import is_sandbox_builtin_workspace
from ._git_url import git_repo_folder_name
from ._project_import_export import (
    _resolve_project_dir,
    build_download_response,
    export_project_sse,
    import_project,
    preview_project_import,
)

from ..auth_setup import get_auth
from ._org_directory import (
    fetch_bo_roster,
    check_org_work,
    provision_roster_users,
    same_org_users,
    run_org_work,
    sync_mock_org_ids,
)
from ..deps import (
    get_current_auth,
    get_current_user_id,
    get_engine,
    get_agent_board_store,
    get_publish_service,
    get_sandbox_port_pool,
    get_socketio_server,
    get_user_db,
    get_registry_pat_for_user,
    get_registry_pat_for_user_async,
    validate_model_selection,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/agent-board", tags=["agent-board"])
APP_DEV_SOLUTION_ID = "app-dev"
APP_DEV_DEFAULT_ROLE_ID = "default"
SOLUTION_UPGRADE_REQUIRED_CODE = "solution_upgrade_required"


def _parse_member_ids_form(raw: object) -> list[str]:
    """Parse member ids from a form field (JSON array or comma-separated)."""
    if not isinstance(raw, str) or not raw.strip():
        return []
    text = raw.strip()
    try:
        parsed = json.loads(text)
        if isinstance(parsed, list):
            return [str(x).strip() for x in parsed if str(x).strip()]
    except (ValueError, json.JSONDecodeError):
        pass
    return [part.strip() for part in text.split(",") if part.strip()]


def _member_org_allowed(actor_org: str, candidate_org: str) -> bool:
    """只有同一个非空组织的人才能互相邀请。

    未归属组织的人**谁也邀请不了**：没有组织边界就没有"这些人是一伙的"这个依据，
    放行等于让任何人邀请系统里的任何人。这是守卫不是展示——列表那边过滤了、
    这里不拦的话，直接构造请求照样能把人拉进来。
    """
    actor_org = actor_org.strip()
    candidate_org = candidate_org.strip()
    if not actor_org:
        return False
    return candidate_org == actor_org


def _valid_member_ids(
    candidate_ids: list[str], exclude_user_id: str, *,
    deadline: float | None = None, cancelled: threading.Event | None = None,
) -> list[str]:
    """按本地 users 表判定可邀请的人（mock 模式，以及 bo 不可达时的回落）。"""
    user_db = get_user_db()
    auth = get_auth()
    if auth.config.oauth.mock:
        sync_mock_org_ids(user_db, auth, deadline=deadline, cancelled=cancelled)
    check_org_work(deadline, cancelled)
    actor = user_db.get_by_id(exclude_user_id)
    actor_org = (actor.org_id if actor else "") or ""
    result: list[str] = []
    for uid in dict.fromkeys(candidate_ids):
        check_org_work(deadline, cancelled)
        if uid == exclude_user_id:
            continue
        candidate = user_db.get_by_id(uid)
        if candidate is not None and _member_org_allowed(
            actor_org,
            (candidate.org_id or ""),
        ):
            result.append(uid)
    return result


async def resolve_member_ids(
    candidate_ids: list[str], auth_user: AuthenticatedUser
) -> list[str]:
    """把请求里的候选人解析成可写入的本地 user_id，**以当前 bo 花名册为准**。

    所有写成员的入口都走这里：加成员、建项目带成员、从会话建项目、暂存待定成员。
    分散判定是这块反复出问题的根源——只改一个入口，别的入口照旧把没登录过的同事
    静默丢掉，而调用方看不出区别。

    真实模式下花名册是唯一权威，不看本地缓存的 org_id：本地那份只增不减
    （``set_org_ids`` 不会清掉花名册里已经消失的人），离职同事的 org 会一直挂着，
    拿本地判定等于让已经离开组织的人还能被拉进项目。

    花名册取不到时（bo 不可达、没配 endpoint、旧版 client）回落到本地判定。
    这是有意的可用性取舍：bo 掉线时本地 org 是同一个权威的陈旧副本，用它不比
    今天的行为更差；直接拒绝会让 bo 一抖动就谁也加不了人。
    """
    # No invitations means no membership decision. Avoid coupling private
    # project creation/conversion to the roster's availability or DB budget.
    if not candidate_ids:
        return []
    auth = get_auth()
    actor_id = auth_user.user_id
    if auth.config.oauth.mock:
        return await run_org_work(
            get_user_db(), lambda deadline, cancelled: _valid_member_ids(
                candidate_ids, actor_id, deadline=deadline, cancelled=cancelled,
            ),
        )

    roster = await fetch_bo_roster(auth, auth_user.token)
    if roster is None:
        return await run_org_work(
            get_user_db(), lambda deadline, cancelled: _valid_member_ids(
                candidate_ids, actor_id, deadline=deadline, cancelled=cancelled,
            ),
        )
    if not roster.org_id:
        return []

    user_db = get_user_db()
    local_by_roster_id = await run_org_work(
        user_db, lambda deadline, cancelled: provision_roster_users(
            user_db, roster, caller_id=actor_id, deadline=deadline, cancelled=cancelled,
        ),
    )
    allowed = set(local_by_roster_id.values())
    result: list[str] = []
    for uid in dict.fromkeys(candidate_ids):
        local_id = local_by_roster_id.get(uid, uid)
        if local_id == actor_id or local_id not in allowed:
            continue
        result.append(local_id)
    return result


def _ensure_user_sandbox_ports(session_id: str, workspace: Path) -> None:
    """Ensure the user's shared sandbox port block for headless sessions."""
    del workspace
    session = get_engine().session_manager.index.get(session_id)
    if session is not None:
        get_sandbox_port_pool().ensure_user_block(session.user_id)


def _resolve_user_home(user_id: str) -> Path:
    """Resolve and register the deployment's selected user home."""
    return get_engine()._ensure_user_home(user_id)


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
    *,
    reject_home: bool = False,
) -> None:
    """Keep project files separate from Blade's own runtime state."""

    assert runtime.host_home is not None
    candidate = _resolve_dir_path(workspace_path, runtime.host_home).resolve()
    if reject_home and candidate == runtime.host_home.resolve():
        raise HTTPException(422, "请选择用户主目录下的项目文件夹")
    state_root = (runtime.host_home / ".blade").resolve()
    try:
        candidate.relative_to(state_root)
    except ValueError:
        pass
    else:
        raise HTTPException(422, "项目文件夹不能放在 Blade 平台状态目录中")
    if is_sandbox_builtin_workspace(candidate, runtime.host_home):
        raise HTTPException(422, "项目文件夹不能放在内置技能目录中")


def _get_project_or_404(project_id: int, user_id: str) -> AgentBoardProject:
    """Read gate: any project member (owner or collaborator) may view."""
    store = get_agent_board_store()
    project = store.get_for_member(project_id, user_id)
    if not project:
        raise HTTPException(404, "项目不存在")
    return project


def _new_project_workspace_name() -> str:
    """Return a unique internal folder name independent of the display title."""
    return f"project-{uuid.uuid4().hex[:12]}"


async def _start_project_bootstrap(
    project: AgentBoardProject,
    user_id: str,
    uploaded_files: list[str] | None = None,
    has_include: bool = False,
    model: str | None = None,
    enable_thinking: bool | None = None,
    runtime: ProjectRuntime | None = None,
    origin: ProjectBootstrapOrigin = ProjectBootstrapOrigin.NEW,
    git_url: str = "",
    template_name: str = "",
    original_requirement: str = "",
    refs: list[dict[str, str]] | None = None,
    initial_mode: str = "executing",
    reasoning_level: str | None = None,
    registry_token: str | None = None,
    excluded_computers: list[str] | None = None,
) -> str:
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
        workspace_path=project.workspace_path,
        materialize_workspace=True,
        origin=origin,
        git_url=git_url,
        template_name=template_name,
        original_requirement=original_requirement,
        refs=refs,
        initial_mode=initial_mode,
        reasoning_level=reasoning_level,
        registry_token=registry_token,
        excluded_computers=excluded_computers,
    )


def _resolve_project_root(
    project_id: int,
    user_id: str,
    project: AgentBoardProject | None = None,
) -> tuple[AgentBoardProject, Path, Path]:
    """Resolve a project's host paths.

    ``project`` 是调用方已经查到的同一行——传进来就跳过成员校验那次 JOIN。位置
    参数而不是关键字参数：测试里普遍用 `lambda *_args` 桩住这个函数。
    """
    if project is None:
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

    stdout = stdout_bytes.decode(errors="replace").rstrip("\r\n")
    stderr = stderr_bytes.decode(errors="replace").strip()
    if check and proc.returncode != 0:
        raise HTTPException(400, stderr or stdout or f"Git 命令失败: {proc.returncode}")
    assert proc.returncode is not None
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


STATUS_CHANGES_LIMIT = 500


def _parse_porcelain_status(
    output: str,
    *,
    path_prefix: str = "",
    limit: int | None = None,
) -> tuple[list[dict[str, str]], int]:
    """Parse porcelain v1 records, keeping at most ``limit`` of them.

    返回 (变更列表, 匹配到的总条数)。超过上限的部分只计数不构造——几十万个 dict
    光是建出来就要几百 MB，而调用方拿它也只是丢掉。

    截断只会丢未跟踪文件：git 先输出已跟踪的变更、再输出未跟踪的，所以按顺序截
    断之后，"有没有已跟踪的变更"（`_needs_change_stats`）在截断后的列表上判断仍
    然准确。
    """
    changes: list[dict[str, str]] = []
    total = 0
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
        total += 1
        if limit is not None and len(changes) >= limit:
            continue
        changes.append(
            {
                "path": raw_path,
                "index_status": xy[0],
                "worktree_status": xy[1],
                "status": status,
            }
        )
    return changes, total


def _join_runtime_path(runtime: ProjectRuntime, parent: str, child: str) -> str:
    return str(PurePosixPath(parent) / child)


@router.get("/ls/{workspace_path:path}")
async def list_dir(
    workspace_path: str,
    user_id: str = Depends(get_current_user_id),
):
    """List directories (and files) under a path on the user's cloud PC."""
    runtime = await default_project_runtime(user_id)
    assert runtime.host_home is not None
    resolved = _resolve_dir_path(workspace_path, runtime.host_home)
    try:
        return await asyncio.to_thread(
            _scan_dir_entries, resolved, runtime.host_home
        )
    except PermissionError:
        raise HTTPException(403, "无权访问该目录")


def _scan_dir_entries(resolved: Path, host_home: Path) -> list[dict]:
    """Read one directory level. Every syscall here stays off the event loop.

    ``iterdir`` plus one ``is_dir`` per child is a stat syscall per entry, so
    the cost grows with the directory. Production ``/app/workspace`` holds
    142481 files (#2055).
    """
    if not resolved.is_dir():
        return []
    return [
        {
            "name": child.name,
            "path": _to_user_visible_path(child, host_home),
            "is_dir": child.is_dir(),
        }
        for child in sorted(
            resolved.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower())
        )
        if child.name != ".git"
    ]


@router.get("/check-path")
async def check_path(
    path: str = Query(...),
    user_id: str = Depends(get_current_user_id),
):
    """Check if a path already exists."""
    runtime = await default_project_runtime(user_id)
    assert runtime.host_home is not None
    resolved = _resolve_dir_path(path, runtime.host_home)
    return {
        "exists": resolved.exists(),
        "is_dir": resolved.is_dir() if resolved.exists() else False,
    }


class CreateProjectRequest(BaseModel):
    excluded_computers: list[str] = Field(default_factory=list)
    description: str = ""
    create_mode: str  # "blank" | "local"
    source_path: str = ""  # local 模式的一次性复制来源
    import_uploaded_folder: bool = False
    model: str = ""
    enable_thinking: bool | None = None
    member_user_ids: list[str] = []  # 创建时邀请的协作成员（不含创建者本人）
    template_name: str = ""
    original_requirement: str = ""
    refs: list[SkillRef] = Field(default_factory=list, max_length=20)
    initial_mode: str = "executing"
    reasoning_level: str = ""


class CreateProjectFromSessionRequest(BaseModel):
    session_id: str
    path: str
    name: str = ""
    upgrade_solution: bool = False


class ImportLocalProjectRequest(BaseModel):
    workspace_path: str
    description: str = ""


class ImportGitProjectRequest(BaseModel):
    repo_url: str
    parent_path: str
    description: str = ""


class UpdateProjectRequest(BaseModel):
    name: str | None = None
    description: str | None = None


@router.get("/projects")
def list_projects(user_id: str = Depends(get_current_user_id)):
    store = get_agent_board_store()
    user_db = get_user_db()
    projects = store.list_for_member(user_id)
    users_by_id = user_db.get_by_ids({project.user_id for project in projects})

    result = []
    for project in projects:
        data = asdict(project)
        owner = users_by_id.get(project.user_id)
        data["owner_username"] = owner.username if owner else None
        data["owner_display_name"] = owner.display_name if owner else None
        result.append(data)
    return result


@router.get("/assignable-users")
async def list_assignable_users(
    scope: str = "all",
    auth_user: AuthenticatedUser = Depends(get_current_auth),
):
    """List users that can be invited to a project or assigned tasks.

    只返回与当前用户**同一非空组织**的人（空组织与空组织不算同组织，未归属者互不可见）。
    组织来源：mock 模式读 ``mock_users[].properties.org_id``，真实模式用调用者令牌查
    bo 的 ``/me/org/members``；两者都把 org 落到本地 ``users.org_id``。

    未归属组织（或真实模式取不到 bo 组织）时返回空：没有组织边界就没有"可以邀请谁"
    的依据，返回全量等于让任何人邀请系统里的任何人。
    """
    del scope
    user_db = get_user_db()
    auth = get_auth()
    user_id = auth_user.user_id

    if auth.config.oauth.mock:
        def mock_members(deadline: float, cancelled: threading.Event):
            sync_mock_org_ids(user_db, auth, deadline=deadline, cancelled=cancelled)
            check_org_work(deadline, cancelled)
            me = user_db.get_by_id(user_id)
            check_org_work(deadline, cancelled)
            my_org = (me.org_id if me else "") or ""
            return same_org_users(user_db, my_org) if my_org.strip() else []
        return await run_org_work(user_db, mock_members)

    roster = await fetch_bo_roster(auth, auth_user.token)
    if roster is not None and roster.org_id:
        local_by_roster_id = await run_org_work(
            user_db, lambda deadline, cancelled: provision_roster_users(
                user_db, roster, caller_id=user_id, deadline=deadline, cancelled=cancelled,
            ),
        )
        return [
            {
                "id": local_by_roster_id[m.id],
                "username": m.username,
                "display_name": m.display_name,
                "avatar_url": m.avatar_url,
            }
            for m in roster.items
            if m.id in local_by_roster_id
        ]
    return []


@router.get("/projects/check-path")
async def check_path_exists(
    path: str = "/root", user_id: str = Depends(get_current_user_id)
):
    """检查容器路径是否已存在。"""
    user_home = await get_engine().ensure_user_home_async(user_id)
    try:
        host_dir = _resolve_project_dir(path, user_home)
        return {"exists": host_dir.exists(), "is_dir": host_dir.is_dir()}
    except HTTPException:
        return {"exists": False, "is_dir": False}


@router.get("/projects/{project_id}")
def get_project(project_id: int, user_id: str = Depends(get_current_user_id)):
    project = _get_project_or_404(project_id, user_id)
    return asdict(project)


class AddMemberRequest(BaseModel):
    user_id: str


def _member_view(member, user_db) -> dict[str, object]:  # noqa: ANN001
    user = user_db.get_by_id(member.user_id)
    return {
        "user_id": member.user_id,
        "role": member.role,
        "username": user.username if user else member.user_id,
        "display_name": user.display_name if user else None,
        "avatar_url": user.avatar_url if user else None,
        "added_at": member.added_at,
    }


@router.get("/projects/{project_id}/members")
def list_members(project_id: int, user_id: str = Depends(get_current_user_id)):
    _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    user_db = get_user_db()
    return [_member_view(m, user_db) for m in store.list_members(project_id)]


@router.post("/projects/{project_id}/members")
async def add_member(
    project_id: int,
    req: AddMemberRequest,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
):
    user_id = auth_user.user_id
    project = await asyncio.to_thread(
        _get_project_or_404, project_id, user_id
    )
    if project.owner_session_id:
        raise HTTPException(400, "对话的任务看板不能添加成员")
    user_db = get_user_db()
    resolved = await resolve_member_ids([req.user_id], auth_user)

    def write_add_member():
        if not resolved:
            if user_db.get_by_id(req.user_id) is None:
                raise HTTPException(404, "用户不存在")
            raise HTTPException(403, "只能添加同组织成员")
        member_id = resolved[0]
        store = get_agent_board_store()
        store.add_member(project_id, member_id, added_by=user_id)
        return [_member_view(m, user_db) for m in store.list_members(project_id)]

    return await asyncio.to_thread(write_add_member)


@router.delete("/projects/{project_id}/members/{member_user_id}")
def remove_member(
    project_id: int,
    member_user_id: str,
    user_id: str = Depends(get_current_user_id),
):
    store = get_agent_board_store()
    if not store.is_member(project_id, user_id):
        raise HTTPException(404, "项目不存在")
    if not store.is_owner(project_id, user_id):
        raise HTTPException(403, "只有创建者可以移除成员")
    if store.is_owner(project_id, member_user_id):
        raise HTTPException(400, "不能移除项目创建者")
    if not store.remove_member(project_id, member_user_id):
        raise HTTPException(404, "成员不存在")
    user_db = get_user_db()
    return [_member_view(m, user_db) for m in store.list_members(project_id)]


class PendingMembersRequest(BaseModel):
    session_id: str
    user_ids: list[str] = []


@router.post("/projects/pending-members")
async def set_pending_members(
    req: PendingMembersRequest,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
):
    """Stash collaborators chosen at hero-create time against the session.

    The software-factory project is created lazily when the agent runs
    ``blade project create``; these collaborators are applied at that moment
    (see ``create_project_from_session``). Only the session owner may set them.
    """
    user_id = auth_user.user_id
    engine = get_engine()
    session = engine.session_manager.index.get(req.session_id)
    if session is None or session.user_id != user_id:
        raise HTTPException(404, "会话不存在")
    valid = await resolve_member_ids(req.user_ids, auth_user)
    await asyncio.to_thread(
        lambda: get_agent_board_store().set_pending_members(req.session_id, valid)
    )
    return {"ok": True, "pending_member_count": len(valid)}


def _ensure_session_board_project(session_id: str, user_id: str) -> AgentBoardProject:
    engine = get_engine()
    session = engine.session_manager.index.get(session_id)
    if session is None:
        raise HTTPException(404, "会话不存在")

    store = get_agent_board_store()
    project = store.get_by_session(session_id)
    if project is not None and store.is_member(project.id, user_id):
        return project
    raise HTTPException(404, "当前会话尚未创建项目")


@router.get("/sessions/{session_id}/board-project")
def get_session_board_project(
    session_id: str, user_id: str = Depends(get_current_user_id)
):
    project = _ensure_session_board_project(session_id, user_id)
    return asdict(project)


@router.get("/sessions/{session_id}/task-container")
async def get_session_task_container(
    session_id: str,
    create: bool = Query(True),
    probe: bool = Query(False),
    user_id: str = Depends(get_current_user_id),
):
    """Where this conversation's board tasks live, creating it on first use.

    A conversation inside a software-factory project keeps using that project.
    Everything else — a plain chat with no project at all — gets a private task
    container so it can dispatch and track sub-tasks the same way. The container
    shares the conversation's own workspace, so whatever a task produces shows
    up in the chat's files.

    ``probe=true`` 是界面探测专用的纯读路径：界面靠轮询这个接口才知道看板第一
    次出现，而下面那条对齐链路每次都会解析运行时、必要时还会 UPDATE 工作区，把
    它整个跑在轮询上等于让"只是看一眼"持续产生写入和 daemon 往返。探测只需要
    "有没有"，不需要"对齐好没有"；尚无看板时返回 null。对齐留给真正要派任务的调用（`create=true`
    和 CLI 解析看板 ID）。
    """

    def load_container():
        engine = get_engine()
        session = engine.session_manager.index.get(session_id)
        if session is None:
            raise HTTPException(404, "会话不存在")
        store = get_agent_board_store()
        project = store.get_by_session(session_id)
        if project is not None:
            if not store.is_member(project.id, user_id):
                raise HTTPException(403, "无权访问该会话的任务")
            return engine, session, store, project, None, False
        if session.user_id != user_id:
            raise HTTPException(403, "无权访问该会话的任务")
        existing = store.get_by_owner_session(session_id)
        return engine, session, store, None, existing, False

    engine, session, store, project, existing, blocked = await asyncio.to_thread(
        load_container
    )
    if project is not None:
        return asdict(project)
    if probe:
        return asdict(existing) if existing is not None and not blocked else None
    if existing is None and not create:
        raise HTTPException(404, "当前对话还没有任务看板")
    if existing is None and (session.solution_id or "").strip() == APP_DEV_SOLUTION_ID:
        raise HTTPException(404, "当前会话尚未创建项目")

    runtime = await session_runtime(session_id, user_id)
    workspace_path = engine.session_manager.workspace_display_path(session_id)
    _reject_platform_state_workspace(runtime, workspace_path)
    container = await asyncio.to_thread(
        lambda: store.get_or_create_session_container(
            session_id,
            user_id=user_id,
            name=(session.intent or "").strip() or "当前对话",
            workspace_path=workspace_path,
            solution_id=(session.solution_id or "").strip(),
            biz_role_id=(session.biz_role_id or "").strip(),
        )
    )
    return asdict(container)


def _extract_local_project_zip(project_root: Path, zip_data: bytes) -> None:
    import io
    import zipfile

    project_root = project_root.resolve()
    with zipfile.ZipFile(io.BytesIO(zip_data)) as archive:
        files = [item for item in archive.infolist() if not item.is_dir()]
        for info in files:
            parts = info.filename.split("/")
            relative = (
                "/".join(parts[1:])
                if len(parts) > 1
                and all(item.filename.startswith(parts[0] + "/") for item in files)
                else info.filename
            )
            if not relative:
                continue
            validate_project_content_path(relative)
            dest = (project_root / relative).resolve()
            if not dest.is_relative_to(project_root):
                continue
            validate_project_content_path(dest.relative_to(project_root).as_posix())
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(archive.read(info))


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
        try:
            refs = TypeAdapter(list[SkillRef]).validate_json(str(form.get("refs") or "[]"))
        except ValidationError as exc:
            raise HTTPException(422, "技能引用格式无效") from exc
        try:
            excluded_computers = TypeAdapter(list[str]).validate_json(str(form.get("excluded_computers") or "[]"))
        except ValidationError as exc:
            raise HTTPException(422, "电脑选择格式无效") from exc
        req = CreateProjectRequest(
            excluded_computers=excluded_computers,
            refs=refs,
            description=str(form.get("description") or ""),
            create_mode=str(form.get("create_mode") or "blank"),
            source_path=str(form.get("source_path") or ""),
            import_uploaded_folder=(
                str(form.get("import_uploaded_folder") or "").lower() == "true"
            ),
            model=str(form.get("model") or ""),
            enable_thinking=str(form.get("enable_thinking") or "").lower() == "true"
            if form.get("enable_thinking") is not None
            else None,
            member_user_ids=_parse_member_ids_form(form.get("member_user_ids")),
            template_name=str(form.get("template_name") or ""),
            original_requirement=str(form.get("original_requirement") or ""),
            initial_mode=str(form.get("initial_mode") or "executing"),
            reasoning_level=str(form.get("reasoning_level") or ""),
        )
    else:
        req = CreateProjectRequest.model_validate(await request.json())
    if req.initial_mode not in {"planning", "executing"}:
        raise HTTPException(422, "initial_mode 必须是 planning 或 executing")
    selected_model = None
    if req.model.strip():
        try:
            selected_model = await asyncio.to_thread(
                validate_model_selection, req.model, user_id
            )
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
    else:
        selected_model = await asyncio.to_thread(resolve_bootstrap_model, user_id)
    member_ids = await resolve_member_ids(req.member_user_ids, current_auth)
    runtime = await default_project_runtime(user_id)
    store = get_agent_board_store()
    created_project_dir = False
    resolved: Path | None = None
    if req.create_mode == "local":
        if not req.source_path.strip():
            raise HTTPException(422, "请选择本地文件夹")
        workspace_path = req.source_path.strip()
        _reject_platform_state_workspace(runtime, workspace_path, reject_home=True)
        assert runtime.host_home is not None
        resolved = _resolve_dir_path(workspace_path, runtime.host_home)
        if not resolved.is_dir():
            raise HTTPException(404, "所选文件夹不存在")
    else:
        workspace_name = _new_project_workspace_name()
        projects_path = _join_runtime_path(runtime, runtime.home_path, "projects")
        workspace_path = _join_runtime_path(
            runtime,
            projects_path,
            workspace_name,
        )
        assert runtime.host_home is not None
        resolved = _resolve_dir_path(workspace_path, runtime.host_home)
        if resolved.exists():
            raise HTTPException(409, f"目标文件夹已存在：{workspace_path}")
        resolved.mkdir(parents=True)
        created_project_dir = True

    def persist_project():
        project = None
        try:
            project = store.create(
                user_id=user_id,
                name="",
                description=req.description,
                workspace_path=workspace_path,
                create_mode=req.create_mode,
                member_user_ids=member_ids,
            )
            assert resolved is not None
            uploaded = write_project_uploads_sync(resolved, files)
            if import_zip is not None:
                _extract_local_project_zip(resolved, import_zip.file.read())
            return project, uploaded, import_zip is not None
        except BaseException:
            if project is not None:
                store.delete_for_user(project.id, user_id)
            if resolved is not None:
                rollback_project_directory(resolved, created=created_project_dir)
            raise

    persistence = asyncio.create_task(asyncio.to_thread(persist_project))
    try:
        try:
            project, uploaded_files, has_include = await asyncio.shield(persistence)
        except asyncio.CancelledError:
            try:
                project, _, _ = await persistence
            except Exception:
                pass
            else:
                await asyncio.to_thread(store.delete_for_user, project.id, user_id)
                if resolved is not None:
                    await asyncio.to_thread(
                        rollback_project_directory,
                        resolved,
                        created=created_project_dir,
                    )
            raise
    except BaseException as exc:
        pass
        if isinstance(exc, IntegrityError):
            raise HTTPException(
                409,
                "这个文件夹已经是一个软件工厂项目",
            ) from exc
        raise
    try:

        initialization_session_id = await _start_project_bootstrap(
            project,
            user_id,
            uploaded_files=uploaded_files,
            has_include=has_include,
            model=selected_model,
            enable_thinking=req.enable_thinking,
            runtime=runtime,
            origin=(
                ProjectBootstrapOrigin.UPLOAD
                if req.import_uploaded_folder and uploaded_files
                else ProjectBootstrapOrigin.NEW
            ),
            template_name=req.template_name,
            excluded_computers=req.excluded_computers,
            original_requirement=req.original_requirement,
            refs=[ref.model_dump() for ref in req.refs],
            initial_mode=req.initial_mode,
            reasoning_level=req.reasoning_level or None,
            registry_token=await get_registry_pat_for_user_async(user_id, bearer_token=current_auth.token),
        )
    except BaseException as exc:
        await asyncio.to_thread(store.delete_for_user, project.id, user_id)
        assert resolved is not None
        await asyncio.to_thread(
            rollback_project_directory, resolved, created=created_project_dir
        )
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

    def ignore_runtime_names(_directory: str, names: list[str]) -> list[str]:
        return [name for name in names if name.casefold() in {".pb", "pb_data"}]

    shutil.copytree(
        source,
        target,
        symlinks=True,
        ignore=ignore_runtime_names,
    )
    source_root = Path(os.path.abspath(source))
    source_roots = (source_root, source_root.resolve())
    target_root = Path(os.path.abspath(target))
    for copied in target.rglob("*"):
        if not copied.is_symlink():
            continue
        link = Path(os.readlink(copied))
        if not link.is_absolute():
            continue
        link_target = Path(os.path.normpath(link))
        relative = next(
            (link_target.relative_to(root) for root in source_roots if link_target.is_relative_to(root)),
            None,
        )
        if relative is None:
            continue
        rewritten = os.path.relpath(target_root / relative, copied.parent)
        is_directory = copied.is_dir()
        copied.unlink()
        copied.symlink_to(rewritten, target_is_directory=is_directory)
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
        {
            "session_id": session_id,
            "workspace_path": str(data["to"]),
            "project_id": data.get("project_id"),
            "project_name": data.get("project_name", ""),
        },
        room=session_id,
    )
    workspace = await asyncio.to_thread(get_engine().get_session_sandbox, session_id)
    if (
        (isinstance(workspace, Path))
    ):
        from blade_agent.server.workspace_watchers import (
            rebind_active_workspace_watcher,
        )

        await rebind_active_workspace_watcher(session_id, workspace)


def _capture_previous_session_solution(engine: Any, session_id: str, session: Any) -> Any | None:
    """Read the Solution a session runs *before* an in-place upgrade.

    The snapshot must be captured up front: after the rebind the registry would
    only return the ``app-dev`` package, which does not match the previous
    identity and would fail identity validation on rollback.
    """
    previous = getattr(session, "solution_identity", None)
    if previous is None:
        return None
    source_ref = getattr(previous, "source_ref", None)
    if isinstance(source_ref, BuiltinSolutionRef):
        return engine.solution_registry.get(source_ref.name)
    return engine.get_session_solution(session_id)


def _upgrade_session_to_app_dev(engine: Any, session_id: str) -> None:
    """Bind a plain conversation to the builtin software-factory Solution.

    Only the platform's own ``app-dev`` package may be selected here; callers
    cannot ask for an arbitrary Solution. The session id, history and workspace
    stay untouched.
    """
    identity = SessionSolutionIdentity.from_source_ref(
        BuiltinSolutionRef(APP_DEV_SOLUTION_ID)
    )
    solution = engine.solution_registry.get(APP_DEV_SOLUTION_ID)
    engine.replace_session_solution_snapshot(
        session_id,
        solution,
        solution_identity=identity,
        biz_role_id=APP_DEV_DEFAULT_ROLE_ID,
        preserve_user_skills=True,
    )


def _restore_session_solution(
    engine: Any,
    session_id: str,
    session: Any,
    *,
    previous_solution: Any | None,
) -> None:
    """Restore the session's previous Solution after a failed upgrade."""
    previous = getattr(session, "solution_identity", None)
    if previous is None or previous_solution is None:
        return
    engine.replace_session_solution_snapshot(
        session_id,
        previous_solution,
        solution_identity=previous,
        biz_role_id=getattr(session, "biz_role_id", None),
        preserve_user_skills=True,
    )


@router.post("/projects/from-session")
async def create_project_from_session(
    req: CreateProjectFromSessionRequest,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
):
    user_id = auth_user.user_id
    engine = get_engine()
    manager = engine.session_manager
    session = manager.index.get(req.session_id)
    if session is None or session.user_id != user_id:
        raise HTTPException(404, "会话不存在")
    if session.chat_group_id is not None:
        raise HTTPException(409, "聊天分组中的会话不能加入软件工厂项目")
    store = get_agent_board_store()
    if await asyncio.to_thread(
        lambda: store.get_by_session(req.session_id) is not None
    ):
        raise HTTPException(409, "当前会话已经属于项目")
    current_solution_id = (session.solution_id or "").strip()
    is_app_dev_session = current_solution_id == APP_DEV_SOLUTION_ID
    # A plain conversation has neither the software-factory identity, skills nor
    # UI. Creating the project must not silently change what the conversation is,
    # so it needs the user's explicit consent to upgrade the session first.
    if not is_app_dev_session and not req.upgrade_solution:
        raise HTTPException(
            409,
            {
                "code": SOLUTION_UPGRADE_REQUIRED_CODE,
                "detail": (
                    "当前会话还不是软件工厂会话，创建项目会把它升级为软件工厂会话。"
                    "请先用 AskUserQuestion 征得用户同意，再带 upgrade_solution=true 重试。"
                ),
            },
        )
    runtime = await session_runtime(req.session_id, user_id)
    from_path = manager.workspace_display_path(req.session_id)
    old_workspace_path = session.workspace_path
    target_path = req.path.strip()
    if not target_path:
        raise HTTPException(422, "项目路径不能为空")
    target_root: Path | None = None
    assert runtime.host_home is not None
    current_root = await asyncio.to_thread(
        lambda: manager.sandbox_workspace_for_session(req.session_id).resolve()
    )
    target_root = _resolve_dir_path(target_path, runtime.host_home).resolve()
    normalized_target = _to_user_visible_path(target_root, runtime.host_home)
    same_path = target_root == current_root
    _reject_platform_state_workspace(runtime, normalized_target)
    created_target = False
    project: AgentBoardProject | None = None
    try:
        assert target_root is not None
        if same_path:
            if not target_root.is_dir():
                raise HTTPException(404, "当前工作目录不存在")
            raise HTTPException(
                422,
                "当前工作目录不能原地保存为项目，请选择新的项目文件夹",
            )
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
        pending_members = await resolve_member_ids(
            await asyncio.to_thread(store.list_pending_members, req.session_id),
            auth_user,
        )
        project_name = req.name.strip() or session.intent.strip()
        should_upgrade_solution = not is_app_dev_session
        # Capture the pre-upgrade Solution now: after the rebind the registry would
        # only return the app-dev package and rollback could not restore the old one.
        previous_solution = (
            _capture_previous_session_solution(engine, req.session_id, session)
            if should_upgrade_solution
            else None
        )

        def persist_session_project():
            project = None
            upgraded = False
            try:
                project = store.create(
                    user_id=user_id,
                    name=project_name,
                    description=session.intent or "",
                    workspace_path=normalized_target,
                    create_mode="local",
                    member_user_ids=pending_members,
                )
                # The link row must record the identity the conversation has once
                # this request finishes, not the pre-upgrade one, otherwise project
                # session lists and exports keep reporting the old Solution.
                link_solution_id = (
                    APP_DEV_SOLUTION_ID if should_upgrade_solution else (session.solution_id or "")
                )
                link_biz_role_id = (
                    APP_DEV_DEFAULT_ROLE_ID
                    if should_upgrade_solution
                    else (session.biz_role_id or "")
                )
                store.add_session(
                    project_id=project.id,
                    session_id=req.session_id,
                    session_type="conversation",
                    label=project_name,
                    solution_id=link_solution_id,
                    biz_role_id=link_biz_role_id,
                )
                store.clear_pending_members(req.session_id)
                manager.clear_standalone_workspace_path(req.session_id)
                if should_upgrade_solution:
                    _upgrade_session_to_app_dev(engine, req.session_id)
                    upgraded = True
                change = _workspace_change_entry(
                    from_path=from_path,
                    to_path=normalized_target,
                    project=project,
                    files_copied=files_copied,
                )
                # The runner owns this session's history and appends the
                # workspace_change record with its own branch tip. Writing it
                # here would use a stale branch tip and be rejected as
                # stale_target while the runner waits for this tool call.
                store.transfer_session_port_leases_to_project(
                    host_id=get_host_id(),
                    session_id=req.session_id,
                    project_id=project.id,
                    runtime_user_id=user_id,
                )
                return project, change
            except BaseException:
                if upgraded:
                    _restore_session_solution(
                        engine,
                        req.session_id,
                        session,
                        previous_solution=previous_solution,
                    )
                if project is not None:
                    store.delete_for_user(project.id, user_id)
                manager.index.update_workspace_path(req.session_id, old_workspace_path)
                if created_target and target_root is not None:
                    rollback_project_directory(target_root, created=True)
                raise

        project, change = await asyncio.to_thread(persist_session_project)
    except Exception as exc:
        if project is not None:
            await asyncio.to_thread(store.delete_for_user, project.id, user_id)
        manager.index.update_workspace_path(req.session_id, old_workspace_path)
        if created_target:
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
    return {**asdict(project), "files_copied": files_copied, "workspace_change": change}


async def _create_imported_project(
    *,
    user_id: str,
    workspace_path: str,
    description: str,
    runtime: ProjectRuntime,
    origin: ProjectBootstrapOrigin,
    git_url: str = "",
) -> dict[str, object]:
    store = get_agent_board_store()
    try:
        project = store.create(
            user_id=user_id,
            name="",
            description=description,
            workspace_path=workspace_path,
            create_mode="local",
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
    runtime = await default_project_runtime(user_id)
    path = req.workspace_path.strip()
    _reject_platform_state_workspace(runtime, path, reject_home=True)
    assert runtime.host_home is not None
    resolved = _resolve_dir_path(path, runtime.host_home)
    if not resolved.is_dir():
        raise HTTPException(404, "所选文件夹不存在")
    normalized = _to_user_visible_path(resolved, runtime.host_home)
    return await _create_imported_project(
        user_id=user_id,
        workspace_path=normalized,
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
    runtime = await default_project_runtime(user_id)
    parent_path = req.parent_path.strip()
    _reject_platform_state_workspace(runtime, parent_path)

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
def update_project(
    project_id: int,
    req: UpdateProjectRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_agent_board_store()
    existing = store.get_for_member(project_id, user_id)
    if not existing:
        raise HTTPException(404, "项目不存在")
    project = store.update_fields(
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


@router.delete("/projects/{project_id}")
async def delete_project(project_id: int, user_id: str = Depends(get_current_user_id)):
    def load_delete_project():
        store = get_agent_board_store()
        project = store.get_for_user(project_id, user_id)
        if not project:
            raise HTTPException(404, "项目不存在")
        return project, store

    project, store = await asyncio.to_thread(load_delete_project)
    validate_linked_sessions(project.id, store, get_engine(), user_id)
    _reject_busy_sessions(
        [
            linked.session_id
            for linked in await asyncio.to_thread(store.list_sessions, project.id)
        ]
    )
    for task in await asyncio.to_thread(store.list_tasks, project_id):
        if (task.assignee_type == "agent" and task.session_id) or TaskWorkspace.from_json(task.execution_json).mode == "git_worktree":
            try:
                result = await cleanup_board_workspace(task)
            except RuntimeError as exc:
                raise HTTPException(409, str(exc)) from exc
            if not result["removed"]:
                raise HTTPException(409, {
                    "message": "项目工作区仍有成果，请先在看板中确认清理",
                    "workspace_path": result.get("workspace_path"),
                    "cleanup_url": f"/api/agent-board/projects/{project_id}/board-tasks/{task.id}/cleanup",
                })
    await delete_linked_sessions(project.id, store, get_engine(), user_id)
    await asyncio.to_thread(store.delete_for_user, project_id, user_id)
    return {"ok": True}


@router.get("/drafts")
def list_factory_drafts(user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    store = get_agent_board_store()
    sessions = engine.list_sessions(
        user_id=user_id,
        solution_filter=SolutionSourceFilter(
            BuiltinSolutionRef(APP_DEV_SOLUTION_ID)
        ),
    )
    return [
        {
            "session_id": session.id,
            "session_type": "draft",
            "label": (session.intent or "").strip() or UNNAMED_TITLE,
            "biz_role_id": session.biz_role_id or APP_DEV_DEFAULT_ROLE_ID,
            "created_at": (session.updated_at or session.created_at).isoformat(),
        }
        for session in sessions
        if not session.is_headless
        and store.get_by_session(session.id) is None
    ]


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
    return await asyncio.to_thread(_collect_project_sessions, project_id, user_id)


def _collect_project_sessions(project_id: int, user_id: str) -> list[dict]:
    project = _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    engine = get_engine()
    user_db = get_user_db()

    sessions = store.list_sessions(project_id)
    linked_by_id = {
        session.session_id: engine.session_manager.index.get(session.session_id)
        for session in sessions
    }
    owners_by_id = user_db.get_by_ids(
        {
            linked.user_id
            for linked in linked_by_id.values()
            if linked is not None and linked.user_id is not None
        }
    )

    result = []
    for session in sessions:
        data = asdict(session)
        linked_session = linked_by_id[session.session_id]
        intent = (linked_session.intent or "").strip() if linked_session else ""
        if intent:
            data["label"] = intent
        if linked_session:
            try:
                workspace_path = engine.session_manager.workspace_display_path(
                    session.session_id
                )
            except Exception:
                workspace_path = project.workspace_path
        else:
            workspace_path = None
        data["workspace_path"] = workspace_path
        data["workspace_mode"] = (
            "git_worktree"
            if workspace_path
            and workspace_path.startswith(
                f"/root/.blade/worktrees/{project_id}/sessions/"
            )
            else "shared_workspace"
        )
        data["is_headless"] = bool(linked_session.is_headless) if linked_session else False
        owner_id = linked_session.user_id if linked_session else None
        data["owner_user_id"] = owner_id
        owner = owners_by_id.get(owner_id) if owner_id is not None else None
        data["owner_username"] = owner.username if owner else None
        data["owner_display_name"] = owner.display_name if owner else None
        result.append(data)
    return result


@router.post("/projects/{project_id}/sessions")
async def register_project_session(
    project_id: int,
    req: RegisterSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    project = await asyncio.to_thread(_get_project_or_404, project_id, user_id)
    session_id = validate_linked_session_id(req.session_id)
    linked_session = get_engine().session_manager.index.get(session_id)
    if linked_session is None:
        raise HTTPException(404, "会话不存在")
    if linked_session.user_id != user_id:
        raise HTTPException(403, "会话不属于当前用户")
    if linked_session.chat_group_id is not None:
        raise HTTPException(409, "聊天分组中的会话不能加入软件工厂项目")
    if linked_session.status.value in {"running", "streaming"}:
        raise HTTPException(409, "会话正在运行，暂时不能加入软件工厂项目")
    project_execution = await project_runtime(project.id, user_id)
    await session_runtime(session_id, user_id)
    _reject_platform_state_workspace(project_execution, project.workspace_path)
    store = get_agent_board_store()
    existing_project = await asyncio.to_thread(store.get_by_session, session_id)
    if existing_project is not None:
        raise HTTPException(409, "会话已经加入其他软件工厂项目")
    old_workspace_path = linked_session.workspace_path
    from_path = get_engine().session_manager.workspace_display_path(session_id)

    def attach_session():
        try:
            session = store.add_session(
                project_id,
                session_id,
                req.session_type,
                req.label,
                req.solution_id,
                req.biz_role_id,
            )
        except ValueError as exc:
            raise HTTPException(409, "会话已经属于聊天分组或不存在") from exc
        except IntegrityError as exc:
            raise HTTPException(409, "会话已经加入其他软件工厂项目") from exc
        except Exception as exc:
            logger.exception("failed to register project session: %s", session_id)
            raise HTTPException(500, "加入项目失败") from exc
        engine = get_engine()
        try:
            engine.session_manager.clear_standalone_workspace_path(session_id)
            engine.rebind_session_workspace(session_id)
            store.transfer_session_port_leases_to_project(
                host_id=get_host_id(),
                session_id=session_id,
                project_id=project_id,
                runtime_user_id=user_id,
            )
        except Exception:
            store.remove_session(project_id, session_id)
            engine.session_manager.index.update_workspace_path(
                session_id,
                old_workspace_path,
            )
            engine.rebind_session_workspace(session_id)
            raise
        return engine, session

    engine, session = await asyncio.to_thread(attach_session)
    change = _workspace_change_entry(
        from_path=from_path,
        to_path=project.workspace_path,
        project=project,
        files_copied=0,
    )
    try:
        await asyncio.to_thread(lambda: engine.session_manager.history_store(session_id).append(
            {"kind": "workspace_change", "loop_name": "root", "data": change}
        ))
    except Exception:
        logger.exception(
            "failed to record workspace change after attaching session: "
            "session=%s project=%s",
            session_id,
            project_id,
        )
    try:
        await _notify_workspace_change(session_id, change)
    except Exception:
        logger.exception(
            "workspace change notification failed after attaching session: "
            "session=%s project=%s",
            session_id,
            project_id,
        )
    return asdict(session)


@router.delete("/projects/{project_id}/sessions/{session_id}")
async def remove_project_session(
    project_id: int,
    session_id: str,
    user_id: str = Depends(get_current_user_id),
):
    await asyncio.to_thread(_get_project_or_404, project_id, user_id)
    store = get_agent_board_store()
    engine = get_engine()
    linked_record = next(
        (
            item
            for item in await asyncio.to_thread(store.list_sessions, project_id)
            if item.session_id == session_id
        ),
        None,
    )
    if linked_record is None:
        raise HTTPException(404, "会话不存在")
    await reject_board_task_session_deletion(store, session_id)
    _reject_busy_sessions([session_id])
    if await asyncio.to_thread(
        lambda: not store.remove_session(project_id, session_id)
    ):
        raise HTTPException(404, "会话不存在")
    try:
        await engine.delete_session_async(session_id)
    except Exception as exc:
        logger.exception("failed to delete project conversation: %s", session_id)
        with suppress(Exception):
            await asyncio.to_thread(
                store.add_session,
                project_id=project_id,
                session_id=session_id,
                session_type=linked_record.session_type,
                label=linked_record.label,
                solution_id=linked_record.solution_id,
                biz_role_id=linked_record.biz_role_id,
                board_task_id=linked_record.board_task_id,
                board_task_origin_session_id=(
                    linked_record.board_task_origin_session_id
                ),
            )
            engine.session_manager.clear_standalone_workspace_path(session_id)
            engine.rebind_session_workspace(session_id)
        raise HTTPException(500, "删除对话失败") from exc
    return {"ok": True}


async def _proxy_to_session_owner(request: Request, session_id: str):
    route_proxy = getattr(request.app.state, "session_route_proxy", None)
    if route_proxy is None:
        return None
    return await route_proxy.proxy_if_remote(request, session_id)


def _reject_user_assignment_on_container(project: AgentBoardProject) -> None:
    """A conversation's private board has exactly one member: its owner.

    Delegating to a person needs a shared project — a board to see it on and
    somebody to hand it to. Keeping user tasks off containers also keeps the
    live-work story simple: everything a container runs is a task run, so
    tearing it down is one concept rather than two.
    """
    if project.owner_session_id:
        raise HTTPException(400, "对话的任务看板只用于委派给智能体，不能指派给人")


def _resolve_board_agent_config(project_id: int, agent_config_id: int | None, assignee_name: str):
    """Find the agent config a task should execute as.

    An explicit ``agent_config_id`` wins; otherwise the name is looked up in
    this board's own agent roster. Creation and reassignment both go through
    here on purpose — a conversation's task container carries its own
    ``default`` config pointing at that conversation's Solution, and resolving
    it in only one of the two paths is exactly how the same card ends up
    running as a different agent depending on how it was assigned.
    """
    store = get_agent_board_store()
    if agent_config_id is not None:
        config = store.get_agent_config(agent_config_id, project_id)
        if config is None:
            raise HTTPException(404, "智能体配置不存在")
        return config
    if not assignee_name:
        return None
    return next(
        (
            item
            for item in store.list_agent_configs(project_id)
            if item.agent_key == assignee_name
        ),
        None,
    )


def _agent_config_solution(
    config: object | None,
    assignee_name: str,
) -> tuple[str, str]:
    if config is None:
        if assignee_name == APP_DEV_DEFAULT_ROLE_ID:
            return APP_DEV_SOLUTION_ID, APP_DEV_DEFAULT_ROLE_ID
        return "", ""
    solution_id = (getattr(config, "solution_id", "") or "").strip()
    biz_role_id = (getattr(config, "biz_role_id", "") or "").strip()
    agent_key = (getattr(config, "agent_key", "") or "").strip()
    if agent_key == APP_DEV_DEFAULT_ROLE_ID and not solution_id and not biz_role_id:
        return APP_DEV_SOLUTION_ID, APP_DEV_DEFAULT_ROLE_ID
    if solution_id and not biz_role_id:
        biz_role_id = assignee_name or APP_DEV_DEFAULT_ROLE_ID
    return solution_id, biz_role_id


@router.get("/projects/{project_id}/board-tasks/{task_id}/events")
async def list_board_task_events(
    project_id: int,
    task_id: int,
    user_id: str = Depends(get_current_user_id),
):
    def load_list_board_task_events():
        _get_project_or_404(project_id, user_id)
        store = get_agent_board_store()
        task = store.get_task(task_id, project_id)
        if not task:
            raise HTTPException(404, "任务不存在")
        return store, task

    store, task = await asyncio.to_thread(load_list_board_task_events)
    await asyncio.to_thread(sync_task_runtime_events, task)
    return [
        asdict(event)
        for event in await asyncio.to_thread(
            store.list_task_events,
            project_id,
            task_id,
            run_id=task.active_run_id,
        )
    ]


class AddBoardTaskCommentRequest(BaseModel):
    message: str


class StopBoardTaskRequest(BaseModel):
    requester_session_id: str


def _session_owns_board(session_id: str, project_id: int) -> bool:
    """Is this session entitled to raise and manage tasks on this board?

    Either it is a session of a software-factory project, or the board is the
    task container it owns.
    """
    store = get_agent_board_store()
    linked_project = store.get_by_session(session_id)
    if linked_project is not None and linked_project.id == project_id:
        return True
    container = store.get_by_owner_session(session_id)
    return container is not None and container.id == project_id


def _require_project_session(session_id: str, project_id: int, user_id: str) -> None:
    session = get_engine().session_manager.index.get(session_id)
    if session is None or session.user_id != user_id:
        raise HTTPException(403, "session 不属于当前用户")
    if not _session_owns_board(session_id, project_id):
        raise HTTPException(409, "session 不属于当前任务看板")


def _require_linked_project_session(session_id: str, project_id: int) -> None:
    if not _session_owns_board(session_id, project_id):
        raise HTTPException(409, "session 不属于当前任务看板")


def _task_origin_user_id(task: AgentBoardTask) -> str | None:
    origin_session_id = (task.origin_session_id or "").strip()
    if not origin_session_id:
        return None
    session = get_engine().session_manager.index.get(origin_session_id)
    return session.user_id if session else None


def _task_assignee_user_id(task: AgentBoardTask) -> str | None:
    if task.assignee_type != "user":
        return None
    assignee_user_id = (task.assignee_user_id or "").strip()
    if assignee_user_id:
        return assignee_user_id
    assignee_name = (task.assignee_name or "").strip()
    if not assignee_name:
        return None
    user = get_user_db().get_by_username(assignee_name)
    return user.id if user else None


def _require_task_update_actor(task: AgentBoardTask, user_id: str) -> None:
    allowed_user_ids = {
        value
        for value in (_task_origin_user_id(task), _task_assignee_user_id(task))
        if value
    }
    if not allowed_user_ids:
        return
    if user_id not in allowed_user_ids:
        raise HTTPException(403, "只有任务派发人或被指派人可以更新任务")


@router.post("/projects/{project_id}/board-tasks/{task_id}/comments")
def add_board_task_comment(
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
        run_id=task.active_run_id,
        session_id=task.session_id or "board",
        source_id=f"review-comment:{now}",
        kind="review_comment",
        description=comment,
        payload_json=json.dumps({"message": comment}, ensure_ascii=False),
        actor="user",
        created_at=now,
    )
    return _task_payload(task)


@router.post("/projects/{project_id}/board-tasks/{task_id}/stop")
async def stop_board_task(
    project_id: int,
    task_id: int,
    req: StopBoardTaskRequest,
    request: Request,
    user_id: str = Depends(get_current_user_id),
):
    def load_stop_board_task():
        _get_project_or_404(project_id, user_id)
        requester_session_id = req.requester_session_id.strip()
        if not requester_session_id:
            raise HTTPException(400, "requester_session_id 不能为空")
        _require_project_session(requester_session_id, project_id, user_id)
        store = get_agent_board_store()
        task = store.get_task(task_id, project_id)
        if task is None:
            raise HTTPException(404, "任务不存在")
        if not task.origin_session_id or task.origin_session_id != requester_session_id:
            raise HTTPException(403, "只能停止当前会话自己派发的任务")
        if task.assignee_type != "agent":
            raise HTTPException(409, "只有智能体任务可以停止")
        route_session_id = task.session_id or task.origin_session_id
        pending = bool(task.session_id and store.has_open_task_run(task.session_id))
        return route_session_id, task, pending

    route_session_id, task, pending = await asyncio.to_thread(load_stop_board_task)
    if task.status == AgentBoardTaskStatus.ARCHIVE or (
        task.status == AgentBoardTaskStatus.ENDED and not pending
    ):
        return _task_payload(task)

    if route_session_id:
        proxied = await _proxy_to_session_owner(request, route_session_id)
        if proxied is not None:
            return proxied
    try:
        stopped_task = await stop_task_run(task)
    except RuntimeError as exc:
        raise HTTPException(409, str(exc)) from exc
    return _task_payload(stopped_task)


@router.post("/projects/{project_id}/board-tasks/{task_id}/rework")
async def request_board_task_rework(
    project_id: int,
    task_id: int,
    req: AddBoardTaskCommentRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    def load_request_board_task_rework():
        user_id = auth.user_id
        project = _get_project_or_404(project_id, user_id)
        comment = req.message.strip()
        if not comment:
            raise HTTPException(400, "追问内容不能为空")
        store = get_agent_board_store()
        task = store.get_task(task_id, project_id)
        if not task:
            raise HTTPException(404, "任务不存在")
        if task.assignee_type != "agent" or task.status != AgentBoardTaskStatus.ENDED:
            raise HTTPException(409, "只有已结束的智能体任务可以继续追问")
        return comment, project, task

    comment, project, task = await asyncio.to_thread(
        load_request_board_task_rework
    )
    if not task.session_id or await asyncio.to_thread(get_engine().session_manager.index.get, task.session_id) is None:
        raise HTTPException(409, "历史会话不可用")
    await _ensure_board_task_skill_credentials(
        project, auth, task.solution_id, task.biz_role_id
    )
    try:
        updated_task = await dispatch_task(task, project, actor=auth.user_id, instruction=comment)
    except RuntimeError as exc:
        raise HTTPException(409, str(exc)) from exc
    await emit_board_task_changed(project_id, updated_task, "updated")
    return _task_payload(updated_task)


class CreateBoardTaskRequest(BaseModel):
    title: str
    description: str = ""
    assignee_type: str = "user"
    assignee_name: str = ""
    assignee_user_id: str | None = None  # UI 直选成员时传；CLI 走 assignee_name(username)
    agent_config_id: int | None = None
    solution_id: str | None = None
    biz_role_id: str | None = None
    origin_session_id: str | None = None


class UpdateBoardTaskRequest(BaseModel):
    title: str | None = None
    description: str | None = None
    status: AgentBoardTaskStatus | None = None
    assignee_type: str | None = None
    assignee_name: str | None = None
    assignee_user_id: str | None = None
    agent_config_id: int | None = None
    clear_agent_config_id: bool = False
    solution_id: str | None = None
    clear_solution_id: bool = False
    biz_role_id: str | None = None
    clear_biz_role_id: bool = False
    origin_session_id: str | None = None


def _resolve_assignee_user(
    project_id: int, explicit_id: str | None, assignee_name: str
) -> tuple[str | None, str]:
    """Resolve the structured assignee user for a ``user`` task (weak link).

    Returns ``(assignee_user_id, assignee_name)``. An explicit id (from the UI
    member picker) or a username in ``assignee_name`` (from ``blade kanban
    --human``) is resolved to a real user and must be a project member. Free
    text that matches no user is kept as a plain label with no structured id.
    """
    store = get_agent_board_store()
    user_db = get_user_db()
    if explicit_id:
        user = user_db.get_by_id(explicit_id)
        if user is None:
            raise HTTPException(404, "指派用户不存在")
        if not store.is_member(project_id, explicit_id):
            raise HTTPException(400, "指派用户不是项目成员")
        return explicit_id, (assignee_name.strip() or user.username)
    name = assignee_name.strip()
    if name:
        user = user_db.get_by_username(name)
        if user is not None:
            if not store.is_member(project_id, user.id):
                raise HTTPException(400, f"用户 {name} 不是项目成员")
            return user.id, user.username
    return None, name


@router.get("/projects/{project_id}/board-tasks")
def list_board_tasks(
    project_id: int, user_id: str = Depends(get_current_user_id)
):
    _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    return _task_payloads(store.list_tasks(project_id))


@router.get("/projects/{project_id}/board-tasks/{task_id}")
def get_board_task(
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


def _task_execution_solution(task: AgentBoardTask) -> tuple[str | None, str | None]:
    solution_id = (task.solution_id or "").strip() or None
    if solution_id is None:
        return None, None
    return solution_id, (task.biz_role_id or "").strip() or None


async def _ensure_board_task_skill_credentials(
    project: AgentBoardProject,
    auth: AuthenticatedUser,
    solution_id: str | None,
    biz_role_id: str | None,
) -> None:
    if not solution_id:
        return
    engine = get_engine()
    staged_solution = None
    try:
        solution = engine.solution_registry.get(solution_id)
    except SolutionNotFound:
        if "/" not in solution_id:
            return
        owner_bearer = auth.token if auth.user_id == project.user_id else None
        viewer_token = await get_registry_pat_for_user_async(
            project.user_id, bearer_token=owner_bearer
        ) or owner_bearer
        try:
            staged_solution, _ = await asyncio.to_thread(
                functools.partial(
                    engine.solution_for_new_session, solution_id, viewer_token=viewer_token
                )
            )
        except SolutionNotFound as exc:
            raise HTTPException(404, f"找不到 Solution：{solution_id}") from exc
        solution = staged_solution
    try:
        if not solution.imported_skills and not any(
            role.imported_skills
            for role in solution.roles
            if not biz_role_id or role.id == biz_role_id
        ):
            return
    finally:
        if staged_solution is not None:
            await asyncio.to_thread(engine.release_staged_solution, staged_solution)
    owner_token = auth.token if auth.user_id == project.user_id else None
    pat = await get_registry_pat_for_user_async(
        project.user_id, bearer_token=owner_token
    )
    if not pat:
        raise HTTPException(403, "项目所有者尚未授权 Blade Hub，无法导入任务所需技能")


@router.post("/projects/{project_id}/board-tasks/{task_id}/start")
async def start_board_task(
    project_id: int,
    task_id: int,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
):
    """Any member starts (or takes over) a user-assigned task.

    Weak association: the assignee is only a hint — any member may start the
    task. Creates an interactive session owned by the caller in their own
    workspace, records it as the task's active session (``task.session_id``)
    and moves the task to running. User tasks have no agent task_run; the
    session pointer alone drives the session↔task link.
    """
    user_id = auth_user.user_id
    project = await asyncio.to_thread(_get_project_or_404, project_id, user_id)
    store = get_agent_board_store()
    task = await asyncio.to_thread(store.get_task, task_id, project_id)
    if not task:
        raise HTTPException(404, "任务不存在")
    if task.assignee_type == "agent":
        raise HTTPException(400, "智能体任务由系统自动执行，无需手动发起")
    if task.status not in {AgentBoardTaskStatus.TODO, AgentBoardTaskStatus.RUNNING}:
        raise HTTPException(409, "任务当前状态不能发起")

    engine = get_engine()
    solution_id, biz_role_id = _task_execution_solution(task)
    registry_token = None
    if solution_id:
        registry_token = await asyncio.to_thread(
            get_registry_pat_for_user,
            user_id,
            bearer_token=auth_user.token,
        ) or auth_user.token
    solution_id = solution_id or APP_DEV_SOLUTION_ID
    biz_role_id = biz_role_id or APP_DEV_DEFAULT_ROLE_ID
    await engine.ensure_user_home_async(user_id)
    runtime = await project_runtime(project_id, user_id)
    _reject_platform_state_workspace(runtime, project.workspace_path)


    try:
        session_id = await asyncio.to_thread(
            engine.create_session,
            intent=task.title,
            user_id=user_id,
            solution_id=solution_id,
            biz_role_id=biz_role_id,
            registry_token=registry_token,
            model=resolve_bootstrap_model(user_id),
            is_headless=False,
            pre_init_hook=_ensure_user_sandbox_ports,
            workspace_path=project.workspace_path,
            materialize_workspace=True,
            **(
                {}
            ),
        )
    except SandboxPortPoolExhausted as exc:
        raise HTTPException(409, str(exc)) from exc

    def persist_start():
        store.add_session(
            project_id=project_id,
            session_id=session_id,
            session_type="agent_board_task",
            label=task.title,
            solution_id=solution_id,
            biz_role_id=biz_role_id,
            board_task_id=task.id,
            board_task_origin_session_id=task.origin_session_id,
        )
        previous_session_id = (task.session_id or "").strip()
        if previous_session_id and previous_session_id != session_id:
            store.add_task_event(
                project_id=project_id,
                task_id=task_id,
                session_id=previous_session_id,
                source_id=f"takeover:{previous_session_id}:{session_id}",
                kind="session_replaced",
                description="任务已由新的会话接手",
                actor="user",
                payload_json=json.dumps(
                    {
                        "previous_session_id": previous_session_id,
                        "session_id": session_id,
                    },
                    ensure_ascii=False,
                ),
            )
        updated = store.update_task(
            task_id,
            project_id,
            session_id=session_id,
            status=AgentBoardTaskStatus.RUNNING,
        )
        return updated

    persistence = asyncio.create_task(asyncio.to_thread(persist_start))
    try:
        updated = await asyncio.shield(persistence)
    except asyncio.CancelledError:
        updated = await asyncio.shield(persistence)
    if updated is not None:
        await emit_board_task_changed(project_id, updated, "updated")
    await broadcast_session_created(get_socketio_server(), user_id, session_id)
    return {"session_id": session_id, "task": _task_payload(updated or task)}


@router.post("/projects/{project_id}/board-tasks")
async def create_board_task(
    project_id: int,
    req: CreateBoardTaskRequest,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_id = auth.user_id
    project = await asyncio.to_thread(_get_project_or_404, project_id, user_id)
    title = req.title.strip()
    if not title:
        raise HTTPException(400, "任务标题不能为空")
    if req.assignee_type not in {"user", "agent"}:
        raise HTTPException(400, "assignee_type 仅支持 user 或 agent")
    origin_session_id: str | None = None
    raw_origin = (req.origin_session_id or "").strip()
    if raw_origin:
        await asyncio.to_thread(
            _require_project_session, raw_origin, project_id, user_id
        )
        origin_session_id = raw_origin
        if req.assignee_type == "agent":
            proxied = await _proxy_to_session_owner(request, raw_origin)
            if proxied is not None:
                return proxied
    store = get_agent_board_store()
    assignee_name = req.assignee_name.strip()
    assignee_user_id: str | None = None
    agent_config_id = None
    solution_id = ""
    biz_role_id = ""
    if req.assignee_type == "user":
        _reject_user_assignment_on_container(project)
        assignee_user_id, assignee_name = await asyncio.to_thread(
            _resolve_assignee_user, project_id, req.assignee_user_id, assignee_name
        )
    if req.assignee_type == "agent":
        assignee_name = assignee_name or "default"
        agent_config_id = req.agent_config_id
        config = await asyncio.to_thread(
            _resolve_board_agent_config, project_id, agent_config_id, assignee_name
        )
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
        await _ensure_board_task_skill_credentials(
            project, auth, solution_id, biz_role_id
        )
    persistence = asyncio.create_task(
        asyncio.to_thread(
            lambda: store.create_task(
                project_id,
                title=title,
                description=req.description.strip(),
                status=AgentBoardTaskStatus.TODO,
                assignee_type=req.assignee_type,
                assignee_name=assignee_name,
                assignee_user_id=assignee_user_id,
                agent_config_id=agent_config_id,
                session_id=None,
                solution_id=solution_id,
                biz_role_id=biz_role_id,
                origin_session_id=origin_session_id,
            )
        )
    )
    try:
        task = await asyncio.shield(persistence)
    except asyncio.CancelledError:
        task = await asyncio.shield(persistence)
    if task.assignee_type == "agent":
        try:
            task = await dispatch_task(task, project, actor=auth.user_id)
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from exc
    await emit_board_task_changed(project_id, task, "created")
    return _task_payload(task)


@router.patch("/projects/{project_id}/board-tasks/{task_id}")
async def update_board_task(
    project_id: int,
    task_id: int,
    req: UpdateBoardTaskRequest,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_id = auth.user_id
    project = await asyncio.to_thread(_get_project_or_404, project_id, user_id)
    store = get_agent_board_store()
    current_task = await asyncio.to_thread(store.get_task, task_id, project_id)
    if not current_task:
        raise HTTPException(404, "任务不存在")
    await asyncio.to_thread(_require_task_update_actor, current_task, user_id)

    payload = req.model_dump(exclude_unset=True)
    assignee_type = payload.get("assignee_type")
    status = payload.get("status")
    if assignee_type is not None and assignee_type not in {"user", "agent"}:
        raise HTTPException(400, "assignee_type 仅支持 user 或 agent")

    requested_assignee_name = (
        (req.assignee_name or "").strip()
        if "assignee_name" in payload
        else current_task.assignee_name
    )
    if assignee_type == "agent":
        if (
            "assignee_name" not in payload
            and current_task.assignee_type != "agent"
        ):
            requested_assignee_name = "default"
        requested_assignee_name = requested_assignee_name or "default"
    target_assignee_type = assignee_type or current_task.assignee_type
    assignment_fields_present = any(
        field in payload
        for field in (
            "assignee_type",
            "assignee_name",
            "agent_config_id",
            "clear_agent_config_id",
            "solution_id",
            "clear_solution_id",
            "biz_role_id",
            "clear_biz_role_id",
        )
    )
    target_agent_config_id = (
        None
        if req.clear_agent_config_id
        else (
            req.agent_config_id
            if "agent_config_id" in payload
            else current_task.agent_config_id
        )
    )
    target_solution_id = (
        None
        if req.clear_solution_id
        else (
            req.solution_id
            if "solution_id" in payload
            else current_task.solution_id
        )
    )
    target_biz_role_id = (
        None
        if req.clear_biz_role_id
        else (
            req.biz_role_id
            if "biz_role_id" in payload
            else current_task.biz_role_id
        )
    )
    assignment_changed = assignment_fields_present and (
        target_assignee_type != current_task.assignee_type
        or requested_assignee_name != current_task.assignee_name
        or target_agent_config_id != current_task.agent_config_id
        or target_solution_id != current_task.solution_id
        or target_biz_role_id != current_task.biz_role_id
    )
    if assignment_changed and current_task.assignee_type == "agent" and current_task.session_id:
        if await asyncio.to_thread(store.has_open_task_run, current_task.session_id):
            raise HTTPException(409, "智能体任务正在准备或执行，请先停止后再修改执行配置")
    if (
        assignment_changed
        and current_task.assignee_type == "agent"
        and current_task.status
        in {AgentBoardTaskStatus.TODO, AgentBoardTaskStatus.RUNNING}
    ):
        raise HTTPException(409, "智能体任务正在准备或执行，请先停止后再修改执行配置")
    if (
        assignment_changed
        and current_task.assignee_type == "agent"
        and current_task.status
        in {
            AgentBoardTaskStatus.ENDED,
            AgentBoardTaskStatus.ARCHIVE,
        }
        and target_assignee_type == "agent"
    ):
        raise HTTPException(409, "已结束本轮的智能体任务请通过返工重新执行")

    if current_task.assignee_type == "agent" and status is not None and status != current_task.status:
        if status != AgentBoardTaskStatus.ARCHIVE or current_task.status != AgentBoardTaskStatus.ENDED:
            raise HTTPException(409, "智能体任务的执行状态由平台维护")
        if current_task.session_id and await asyncio.to_thread(store.has_open_task_run, current_task.session_id):
            raise HTTPException(409, "任务有待执行的请求，请先停止")
    if target_assignee_type == "agent" and assignment_changed and status not in {None, AgentBoardTaskStatus.TODO}:
        raise HTTPException(409, "智能体任务的执行状态由平台维护")

    if assignment_changed:
        status = AgentBoardTaskStatus.TODO

    raw_origin = (
        (req.origin_session_id or "").strip()
        if "origin_session_id" in payload
        else (current_task.origin_session_id or "")
    )
    will_keep_origin = not (assignment_changed and target_assignee_type == "user")
    if raw_origin and will_keep_origin and ("origin_session_id" in payload or assignment_changed):
        if "origin_session_id" in payload:
            await asyncio.to_thread(
                _require_project_session, raw_origin, project_id, user_id
            )
        else:
            await asyncio.to_thread(
                _require_linked_project_session, raw_origin, project_id
            )
        if (
            "origin_session_id" in payload
            and not assignment_changed
            and raw_origin != (current_task.origin_session_id or "")
        ):
            raise HTTPException(409, "只有重新分配任务时才能变更派发来源")
        if assignment_changed and target_assignee_type == "agent":
            proxied = await _proxy_to_session_owner(request, raw_origin)
            if proxied is not None:
                return proxied

    updates: dict[str, object] = {}
    if "title" in payload:
        updates["title"] = (req.title or "").strip()
    if "description" in payload:
        updates["description"] = (req.description or "").strip()
    if "status" in payload or assignment_changed:
        updates["status"] = status
    if "origin_session_id" in payload:
        origin_session_id = raw_origin
        if origin_session_id:
            updates["origin_session_id"] = origin_session_id

    if assignee_type == "user":
        _reject_user_assignment_on_container(project)
        resolved_user_id, resolved_name = await asyncio.to_thread(
            lambda: _resolve_assignee_user(
                project_id, req.assignee_user_id, (req.assignee_name or "").strip()
            )
        )
        updates["assignee_type"] = "user"
        updates["assignee_name"] = resolved_name
        updates["assignee_user_id"] = resolved_user_id
        updates["agent_config_id"] = None
        updates["session_id"] = None
        updates["origin_session_id"] = None
        updates["active_run_id"] = None
        updates["solution_id"] = ""
        updates["biz_role_id"] = ""
    elif assignee_type == "agent":
        assignee_name = requested_assignee_name
        agent_config_id = target_agent_config_id
        config = await asyncio.to_thread(
            _resolve_board_agent_config, project_id, agent_config_id, assignee_name
        )
        new_agent_assignment = current_task.assignee_type != "agent"
        if (
            config is not None
            and new_agent_assignment
            and "assignee_name" not in payload
        ):
            assignee_name = config.agent_key
        updates["assignee_type"] = "agent"
        updates["assignee_name"] = assignee_name
        updates["assignee_user_id"] = None
        updates["agent_config_id"] = agent_config_id
        if new_agent_assignment:
            updates["session_id"] = None
            updates["execution_json"] = "{}"
            updates["active_run_id"] = None
        config_solution_id, config_biz_role_id = _agent_config_solution(
            config, assignee_name
        )
        if new_agent_assignment:
            solution_id = (
                None
                if req.clear_solution_id
                else (
                    req.solution_id
                    if "solution_id" in payload
                    else config_solution_id
                )
            )
            biz_role_id = (
                None
                if req.clear_biz_role_id
                else (
                    req.biz_role_id
                    if "biz_role_id" in payload
                    else config_biz_role_id
                )
            )
        else:
            solution_id = target_solution_id
            biz_role_id = target_biz_role_id
        updates["solution_id"] = solution_id
        updates["biz_role_id"] = biz_role_id
    else:
        if "assignee_name" in payload:
            updates["assignee_name"] = (req.assignee_name or "").strip()
        if req.clear_agent_config_id:
            updates["agent_config_id"] = None
        elif "agent_config_id" in payload:
            updates["agent_config_id"] = req.agent_config_id
        if req.clear_solution_id:
            updates["solution_id"] = None
        elif "solution_id" in payload:
            updates["solution_id"] = req.solution_id
        if req.clear_biz_role_id:
            updates["biz_role_id"] = None
        elif "biz_role_id" in payload:
            updates["biz_role_id"] = req.biz_role_id
    if assignment_changed and target_assignee_type == "agent":
        await _ensure_board_task_skill_credentials(
            project,
            auth,
            str(updates.get("solution_id", current_task.solution_id) or ""),
            str(updates.get("biz_role_id", current_task.biz_role_id) or ""),
        )
    if current_task.assignee_type == "agent" and status == AgentBoardTaskStatus.ARCHIVE and status != current_task.status:
        archived = await asyncio.to_thread(store.archive_task, current_task)
        if archived is None:
            raise HTTPException(409, "任务状态已变化，请刷新看板")
        updates.pop("status", None)
    persistence = asyncio.create_task(
        asyncio.to_thread(
            store.update_task,
            task_id,
            project_id,
            **updates,
        )
    )
    try:
        task = await asyncio.shield(persistence)
    except asyncio.CancelledError:
        task = await asyncio.shield(persistence)
    if not task:
        raise HTTPException(404, "任务不存在")
    if target_assignee_type == "agent" and task.status == AgentBoardTaskStatus.TODO and (assignment_changed or assignee_type == "agent"):
        try:
            task = await dispatch_task(task, project, actor=auth.user_id)
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from exc
    await emit_board_task_changed(project_id, task, "updated")
    return _task_payload(task)


class CleanupBoardTaskRequest(BaseModel):
    confirm_dirty: bool = False


@router.post("/projects/{project_id}/board-tasks/{task_id}/cleanup")
async def cleanup_board_task(
    project_id: int, task_id: int, req: CleanupBoardTaskRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_agent_board_store()
    project = await asyncio.to_thread(_get_project_or_404, project_id, user_id)
    task = await asyncio.to_thread(store.get_task, task_id, project_id)
    if task is None:
        raise HTTPException(404, "任务不存在")
    if project.user_id != user_id:
        raise HTTPException(403, "仅项目所有者可以清理任务工作区")
    if task.status != AgentBoardTaskStatus.ARCHIVE:
        raise HTTPException(409, "请先归档任务")
    try:
        result = await cleanup_board_workspace(task, confirm_dirty=req.confirm_dirty)
    except RuntimeError as exc:
        raise HTTPException(409, str(exc)) from exc
    workspace = TaskWorkspace.from_json(task.execution_json)
    if result["removed"] and workspace.worktree_root:
        cleared = replace(workspace, worktree_root="", uncommitted_status="")
        updated = await asyncio.to_thread(store.save_task_workspace, task, cleared.to_json())
        if updated is not None:
            await emit_board_task_changed(project_id, updated, "updated")
    return result


@router.delete("/projects/{project_id}/board-tasks/{task_id}")
async def delete_board_task(project_id: int, task_id: int, user_id: str = Depends(get_current_user_id)):
    store = get_agent_board_store()
    project = await asyncio.to_thread(_get_project_or_404, project_id, user_id)
    task = await asyncio.to_thread(store.get_task, task_id, project_id)
    if task is None:
        raise HTTPException(404, "任务不存在")
    if project.user_id != user_id:
        raise HTTPException(403, "仅项目所有者可以删除任务")
    if task.status == AgentBoardTaskStatus.RUNNING or (
        task.session_id and await asyncio.to_thread(store.has_open_task_run, task.session_id)
    ):
        raise HTTPException(409, "请等待任务结束后再删除")
    if task.status != AgentBoardTaskStatus.ARCHIVE:
        task = await asyncio.to_thread(store.archive_task, task)
        if task is None:
            raise HTTPException(409, "任务状态已变化，请刷新看板")
    try:
        result = await cleanup_board_workspace(task)
    except RuntimeError as exc:
        raise HTTPException(409, str(exc)) from exc
    if not result["removed"]:
        await emit_board_task_changed(project_id, task, "updated")
        return {**result, "deleted": False, "cleanup_url": f"/api/agent-board/projects/{project_id}/board-tasks/{task.id}/cleanup"}
    deleted = await asyncio.to_thread(store.delete_task, task)
    await emit_board_task_changed(project_id, task, "deleted")
    return {"deleted": deleted}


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
def list_agent_configs(project_id: int, user_id: str = Depends(get_current_user_id)):
    _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    return [asdict(c) for c in store.list_agent_configs(project_id)]


@router.post("/projects/{project_id}/agent-configs")
def create_agent_config(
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
def update_agent_config(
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
def delete_agent_config(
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
    def load_list_project_published_apps():
        _get_project_or_404(project_id, user_id)
        store = get_agent_board_store()
        sessions = store.list_sessions(project_id)
        session_ids = {s.session_id for s in sessions}
        service = get_publish_service()
        return service, session_ids

    service, session_ids = await asyncio.to_thread(load_list_project_published_apps)
    if not session_ids:
        return {"items": []}
    items = await service.list_apps(user_id=user_id, session_ids=session_ids)
    return {"items": items}


@router.get("/projects/{project_id}/workspace-dirs")
async def list_workspace_dirs(
    project_id: int, parent: str = "/root", user_id: str = Depends(get_current_user_id)
):
    """列出指定容器路径下的子目录，供导出文件选择器逐级浏览。"""
    project = await asyncio.to_thread(_get_project_or_404, project_id, user_id)
    user_home = await get_engine().ensure_user_home_async(user_id)
    proj_resolved = _resolve_project_dir(project.workspace_path, user_home).resolve()
    host_dir = _resolve_dir_path(parent, user_home)
    dirs = await asyncio.to_thread(
        _scan_workspace_subdirs, host_dir, user_home, proj_resolved
    )
    return {"dirs": dirs, "parent": parent}


def _scan_workspace_subdirs(
    host_dir: Path, user_home: Path, proj_resolved: Path
) -> list[dict]:
    """List child directories for the export picker, off the event loop."""
    if not host_dir.is_dir():
        return []
    home_resolved = user_home.resolve()
    dirs: list[dict] = []
    for child in sorted(host_dir.iterdir()):
        if not child.is_dir() or child.name.startswith("."):
            continue
        child_resolved = child.resolve()
        dirs.append(
            {
                "name": child.name,
                "path": f"/root/{child_resolved.relative_to(home_resolved)}",
                "is_project_root": child_resolved == proj_resolved,
            }
        )
    return dirs


@router.get("/projects/{project_id}/export")
async def export_project(
    project_id: int,
    include_sessions: bool = True,
    workspace_paths: str = "",
    user_id: str = Depends(get_current_user_id),
):
    from starlette.responses import StreamingResponse as SSEResponse

    await asyncio.to_thread(_get_project_or_404, project_id, user_id)
    await project_runtime(project_id, user_id)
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


@router.post("/projects/import/preview")
async def preview_import(
    file: UploadFile, user_id: str = Depends(get_current_user_id),
):
    user_home = await get_engine().ensure_user_home_async(user_id)
    return await run_sync_cancellation_safe(preview_project_import, file, user_home)


@router.post("/projects/import")
async def do_import_project(
    file: UploadFile,
    request: Request,
    background_tasks: BackgroundTasks,
    user_id: str = Depends(get_current_user_id),
):
    form = await request.form()
    workspace_path = str(form.get("workspace_path", "/root"))
    raw = str(form.get("workspace_dir_mapping", ""))
    try:
        ws_mapping = TypeAdapter(dict[str, str]).validate_json(raw, strict=True) if raw else None
    except ValidationError as exc:
        raise HTTPException(400, "目录映射必须是路径名称到目标路径的对象") from exc
    created_session_ids: list[str] = []
    result = await run_sync_cancellation_safe(import_project,
        engine=get_engine(),
        store=get_agent_board_store(),
        file=file,
        workspace_path=workspace_path,
        user_id=user_id,
        resolve_dir_path_fn=_resolve_user_home,
        workspace_dir_mapping=ws_mapping,
        created_session_ids=created_session_ids,
    )
    for session_id in created_session_ids:
        background_tasks.add_task(
            broadcast_user_session_created,
            user_id,
            session_id,
        )
    return result
