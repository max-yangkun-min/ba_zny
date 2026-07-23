"""Project code-change routes backed by the local canonical Git repository."""

from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import asdict
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel

from blade_agent.host.agent_board.local_git import LocalProjectRepository
from blade_agent.host.agent_board.models import AgentBoardProject, AgentBoardTask
from blade_agent.host.agent_board.session_git_refs import (
    SessionGitError as LocalGitError,
)
from blade_agent.server.bridge import create_socket_bridge
from blade_agent.server.deps import (
    get_agent_board_store,
    get_current_user_id,
    get_engine,
    get_socketio_server,
    get_user_db,
)

from .agent_board import (
    _ensure_local_git_source,
    _get_user_home_or_raise,
    _prepare_project_session_repository,
    _resolve_dir_path,
)

router = APIRouter(prefix="/api/agent-board", tags=["agent-board"])
logger = logging.getLogger(__name__)
_merge_dispatches_in_flight: set[tuple[int, int, str]] = set()


class ChangeRevisionRequest(BaseModel):
    revision: int
    head_sha: str


def _require_current_revision(
    expected_revision: int,
    expected_head_sha: str,
    current: dict[str, Any],
    *,
    action: str,
) -> None:
    if (
        expected_revision != current["revision"]
        or expected_head_sha != current["head_sha"]
    ):
        raise HTTPException(409, f"变更已更新，请刷新并评审最新 revision 后再{action}")


def project_repository(project: AgentBoardProject) -> LocalProjectRepository:
    _ensure_local_git_source(project)
    user_home = _get_user_home_or_raise(project.user_id)
    project_root = _resolve_dir_path(project.dir_path, user_home)
    return LocalProjectRepository.for_project(user_home, project_root, project.id)


def bootstrap_project_repository(project: AgentBoardProject) -> dict[str, str]:
    try:
        return project_repository(project).bootstrap()
    except LocalGitError as exc:
        raise HTTPException(409, str(exc)) from exc


def record_task_revision(
    project: AgentBoardProject, task: AgentBoardTask
) -> dict[str, Any] | None:
    """Freeze the delivered task branch tip as a durable board event."""
    store = get_agent_board_store()
    revisions = _revision_events(task.project_id, task.id)
    latest = revisions[-1] if revisions else None
    repository = project_repository(project)
    branch_head = repository.resolve_ref(f"refs/heads/task/{task.id}", required=False)
    if not branch_head:
        return latest
    if latest and latest.get("head_sha") == branch_head:
        try:
            repository.anchor_revision(
                task.id, int(latest.get("revision") or len(revisions)), branch_head
            )
        except (LocalGitError, TypeError, ValueError) as exc:
            logger.warning(
                "补建冻结 revision 引用失败: project=%s task=%s: %s",
                project.id,
                task.id,
                exc,
            )
        return latest
    revision_numbers = [
        int(item["revision"])
        for item in revisions
        if isinstance(item.get("revision"), int)
    ]
    try:
        revision = repository.record_revision(
            task.id, max(revision_numbers, default=0) + 1
        )
    except LocalGitError as exc:
        logger.debug(
            "任务没有可冻结的 Git 交付: project=%s task=%s: %s",
            project.id,
            task.id,
            exc,
        )
        return None
    payload = asdict(revision)
    event = store.add_task_event(
        project_id=task.project_id,
        task_id=task.id,
        session_id=task.session_id or "system",
        source_id=f"change-revision:{revision.revision}:{revision.head_sha}",
        kind="change_revision",
        description=f"已交付变更 revision {revision.revision}",
        payload_json=json.dumps(payload, ensure_ascii=False),
        actor="system",
    )
    if event is not None:
        payload["delivered_at"] = event.created_at
    return payload


def _current_revision(
    project: AgentBoardProject, task: AgentBoardTask
) -> dict[str, Any]:
    revision = record_task_revision(project, task)
    if revision is None:
        raise HTTPException(404, "该任务还没有可评审的代码变更")
    return revision


def _project_or_404(project_id: int, user_id: str) -> AgentBoardProject:
    project = get_agent_board_store().get_for_user(project_id, user_id)
    if project is None:
        raise HTTPException(404, "项目不存在")
    return project


def _json_payload(raw: str) -> dict[str, Any]:
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _revision_events(project_id: int, task_id: int) -> list[dict[str, Any]]:
    events = get_agent_board_store().list_task_events(project_id, task_id)
    revisions = []
    for event in events:
        if event.kind != "change_revision":
            continue
        payload = _json_payload(event.payload_json)
        payload["delivered_at"] = event.created_at
        revisions.append(payload)
    return revisions


def _latest_event_payload(
    project_id: int, task_id: int, kind: str
) -> dict[str, Any] | None:
    events = get_agent_board_store().list_task_events(project_id, task_id)
    event = next((event for event in reversed(events) if event.kind == kind), None)
    return _json_payload(event.payload_json) if event else None


def _is_change_closed(project_id: int, task_id: int) -> bool:
    events = get_agent_board_store().list_task_events(project_id, task_id)
    state_event = next(
        (
            event
            for event in reversed(events)
            if event.kind in {"change_closed", "change_restored"}
        ),
        None,
    )
    return state_event is not None and state_event.kind == "change_closed"


def _change_payload(
    project: AgentBoardProject, task: AgentBoardTask
) -> dict[str, Any] | None:
    try:
        revision = _current_revision(project, task)
    except HTTPException:
        return None
    repo = project_repository(project)
    main_sha = repo.resolve_ref("refs/heads/main")
    head_sha = str(revision["head_sha"])
    closed = _is_change_closed(project.id, task.id)
    merged = repo.is_ancestor(head_sha, main_sha)
    lifecycle = "closed" if closed and not merged else "merged" if merged else "review"
    merge_request = _latest_event_payload(project.id, task.id, "merge_requested")
    try:
        mergeability = "clean" if merged else repo.mergeability(main_sha, head_sha)
        commits = repo.commits(str(revision["base_sha"]), head_sha)
    except LocalGitError:
        mergeability = "unknown"
        commits = []
    return {
        "id": task.id,
        "task_id": task.id,
        "task_title": task.title,
        "task_status": task.status.value,
        "assignee_name": task.assignee_name,
        "branch": revision["branch"],
        "base_sha": revision["base_sha"],
        "head_sha": head_sha,
        "revision": revision["revision"],
        "lifecycle": lifecycle,
        "mergeability": mergeability,
        "merge_requested": bool(
            merge_request and merge_request.get("head_sha") == head_sha
        ),
        "commits": commits,
        "delivered_at": revision["delivered_at"],
        "created_at": task.created_at,
        "updated_at": task.updated_at,
    }


def _main_session(project: AgentBoardProject, task: AgentBoardTask) -> str | None:
    engine = get_engine()
    store = get_agent_board_store()
    candidates = []
    if task.origin_session_id:
        candidates.append(task.origin_session_id)
    candidates.extend(
        item.session_id
        for item in reversed(store.list_sessions(project.id))
        if item.session_type != "agent_board_task"
    )
    for session_id in dict.fromkeys(candidates):
        linked_project = store.get_by_session(session_id)
        if linked_project is None or linked_project.id != project.id:
            continue
        session = engine.session_manager.index.get(session_id)
        if session and session.user_id == project.user_id and not session.is_headless:
            return session_id
    return None


async def _dispatch_merge_request(
    project: AgentBoardProject, task: AgentBoardTask, revision: dict[str, Any]
) -> str:
    session_id = _main_session(project, task)
    if not session_id:
        return "queued"
    message = (
        "<system-notification>\n"
        f"用户请求合并看板任务「{task.title}」(#{task.id}) 的冻结变更。\n"
        f"本地仓库：file:///root/projects/.repos/p-{project.id}.git\n"
        f"任务分支：{revision['branch']}\n"
        f"冻结 revision：{revision['revision']}\n"
        f"冻结 head SHA：{revision['head_sha']}\n"
        "平台已同步当前会话的 main 工作区。"
        "请先验证远端分支 tip 仍等于该 SHA，评审并运行必要验证；"
        "确认后把这个 SHA 合并到最新 main 并 push main。禁止 force push。"
        "若不应合并，请把理由作为评审意见反馈。\n"
        "</system-notification>"
    )
    engine = get_engine()
    dispatch_key = (project.id, task.id, revision["head_sha"])
    if dispatch_key in _merge_dispatches_in_flight:
        return "delivered"
    if engine._has_running_chat(session_id):
        return "queued"
    bridge = create_socket_bridge(get_socketio_server(), engine, session_id)
    _merge_dispatches_in_flight.add(dispatch_key)

    async def run() -> None:
        try:
            await _prepare_project_session_repository(project, session_id)
            await engine.chat(session_id, message, event_handler=bridge)
            _mark_merge_dispatched(task, revision["head_sha"])
        except Exception:
            # merge_requested 事件仍在，后续查询或显式重试会再次投递。
            logger.exception(
                "向主智能体投递合并请求失败: project=%s task=%s", project.id, task.id
            )
        finally:
            _merge_dispatches_in_flight.discard(dispatch_key)

    asyncio.create_task(run(), name=f"merge-request:{project.id}:{task.id}")
    return "delivered"


def _mark_merge_dispatched(task: AgentBoardTask, head_sha: str) -> None:
    get_agent_board_store().add_task_event(
        project_id=task.project_id,
        task_id=task.id,
        session_id=task.origin_session_id or "system",
        source_id=f"merge-dispatched:{head_sha}",
        kind="merge_dispatched",
        description="合并请求已投递给主智能体",
        payload_json=json.dumps({"head_sha": head_sha}, ensure_ascii=False),
        actor="system",
    )


async def process_local_git_projects_once() -> None:
    """Materialize main and reconcile merged tasks for every local user project."""
    store = get_agent_board_store()
    for user_id in get_user_db().list_user_ids():
        for project in store.list_for_user(user_id):
            if project.code_source != "local_git":
                continue
            repo = project_repository(project)
            if not repo.exists():
                continue
            try:
                await asyncio.to_thread(repo.process_markers)
                main_sha = repo.resolve_ref("refs/heads/main")
            except (LocalGitError, OSError):
                continue
            for task in store.list_tasks(project.id):
                if task.status.value in {"done", "archive"}:
                    continue
                revision = record_task_revision(project, task)
                if revision is None:
                    continue
                head_sha = str(revision.get("head_sha") or "")
                if not head_sha or not repo.is_ancestor(head_sha, main_sha):
                    if _is_change_closed(project.id, task.id):
                        continue
                    request = _latest_event_payload(
                        project.id, task.id, "merge_requested"
                    )
                    dispatched = _latest_event_payload(
                        project.id, task.id, "merge_dispatched"
                    )
                    if (
                        request
                        and request.get("head_sha") == head_sha
                        and not (dispatched and dispatched.get("head_sha") == head_sha)
                    ):
                        await _dispatch_merge_request(project, task, revision)
                    continue
                updated = store.update_task(task.id, project.id, status="done")
                if updated is not None:
                    from .agent_board import emit_board_task_changed

                    await emit_board_task_changed(project.id, updated, "updated")


async def run_local_git_worker(interval_seconds: float = 2.0) -> None:
    while True:
        try:
            await process_local_git_projects_once()
        except asyncio.CancelledError:
            raise
        except Exception:
            # 单个脏工作树或损坏仓库不能终止全局补偿循环。
            logger.exception("本地 Git 补偿循环执行失败")
        await asyncio.sleep(interval_seconds)


@router.post("/projects/{project_id}/bootstrap")
async def bootstrap_project(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project = _project_or_404(project_id, user_id)
    result = await asyncio.to_thread(bootstrap_project_repository, project)
    return {"project_id": project.id, **result}


@router.get("/projects/{project_id}/export-git")
async def export_project_main(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project = _project_or_404(project_id, user_id)
    try:
        content = await asyncio.to_thread(project_repository(project).export_main_zip)
    except LocalGitError as exc:
        raise HTTPException(409, str(exc)) from exc
    filename = f"project-{project.id}.zip"
    return Response(
        content=content,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/projects/{project_id}/changes")
async def list_project_changes(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project = _project_or_404(project_id, user_id)
    repo = project_repository(project)
    try:
        repo.process_markers()
        main_sha = repo.resolve_ref("refs/heads/main")
    except LocalGitError as exc:
        raise HTTPException(409, str(exc)) from exc
    items = [
        change
        for task in get_agent_board_store().list_tasks(project_id)
        if (change := _change_payload(project, task)) is not None
    ]
    return {
        "items": list(reversed(items)),
        "default_branch": "main",
        "main_sha": main_sha,
    }


@router.get("/projects/{project_id}/changes/{task_id}")
async def get_project_change(
    project_id: int,
    task_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project = _project_or_404(project_id, user_id)
    task = get_agent_board_store().get_task(task_id, project_id)
    if task is None:
        raise HTTPException(404, "任务不存在")
    change = _change_payload(project, task)
    if change is None:
        raise HTTPException(404, "该任务还没有可评审的代码变更")
    return change


@router.get("/projects/{project_id}/changes/{task_id}/diff")
async def get_project_change_diff(
    project_id: int,
    task_id: int,
    revision: int,
    head_sha: str,
    user_id: str = Depends(get_current_user_id),
):
    project = _project_or_404(project_id, user_id)
    task = get_agent_board_store().get_task(task_id, project_id)
    if task is None:
        raise HTTPException(404, "任务不存在")
    current = _current_revision(project, task)
    _require_current_revision(revision, head_sha, current, action="查看差异")
    try:
        diff = project_repository(project).diff(
            current["base_sha"], current["head_sha"]
        )
    except LocalGitError as exc:
        raise HTTPException(409, str(exc)) from exc
    return {"diff": diff}


@router.post("/projects/{project_id}/changes/{task_id}/merge")
async def request_project_change_merge(
    project_id: int,
    task_id: int,
    req: ChangeRevisionRequest,
    user_id: str = Depends(get_current_user_id),
):
    project = _project_or_404(project_id, user_id)
    store = get_agent_board_store()
    task = store.get_task(task_id, project_id)
    if task is None:
        raise HTTPException(404, "任务不存在")
    if _is_change_closed(project_id, task_id):
        raise HTTPException(409, "变更已关闭，请先恢复后再合并")
    revision = _current_revision(project, task)
    _require_current_revision(req.revision, req.head_sha, revision, action="合并")
    repo = project_repository(project)
    main_sha = repo.resolve_ref("refs/heads/main")
    if repo.is_ancestor(revision["head_sha"], main_sha):
        return {"state": "merged"}
    request_id = f"{project_id}:{task_id}:{revision['head_sha']}"
    payload = {"request_id": request_id, "head_sha": revision["head_sha"]}
    store.add_task_event(
        project_id=project_id,
        task_id=task_id,
        session_id=task.origin_session_id or "system",
        source_id=f"merge-request:{request_id}",
        kind="merge_requested",
        description="用户已请求主智能体评审并合并此变更",
        payload_json=json.dumps(payload, ensure_ascii=False),
        actor="user",
    )
    state = await _dispatch_merge_request(project, task, revision)
    return {"state": state, "request_id": request_id}


@router.post("/projects/{project_id}/changes/{task_id}/close")
async def close_project_change(
    project_id: int,
    task_id: int,
    req: ChangeRevisionRequest,
    user_id: str = Depends(get_current_user_id),
):
    project = _project_or_404(project_id, user_id)
    task = get_agent_board_store().get_task(task_id, project_id)
    if task is None:
        raise HTTPException(404, "任务不存在")
    revision = _current_revision(project, task)
    _require_current_revision(req.revision, req.head_sha, revision, action="关闭")
    try:
        archive_ref = project_repository(project).archive_and_delete_branch(
            task_id, revision["head_sha"]
        )
    except LocalGitError as exc:
        raise HTTPException(409, str(exc)) from exc
    payload = {"head_sha": revision["head_sha"], "archive_ref": archive_ref}
    get_agent_board_store().add_task_event(
        project_id=project_id,
        task_id=task_id,
        session_id="system",
        source_id=f"change-closed:{revision['head_sha']}",
        kind="change_closed",
        description="变更已关闭，代码已保留在归档引用中",
        payload_json=json.dumps(payload, ensure_ascii=False),
        actor="user",
    )
    return {"state": "closed", **payload}


@router.post("/projects/{project_id}/changes/{task_id}/restore")
async def restore_project_change(
    project_id: int,
    task_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project = _project_or_404(project_id, user_id)
    try:
        head_sha = project_repository(project).restore_branch(task_id)
    except LocalGitError as exc:
        raise HTTPException(409, str(exc)) from exc
    get_agent_board_store().add_task_event(
        project_id=project_id,
        task_id=task_id,
        session_id="system",
        source_id=f"change-restored:{head_sha}",
        kind="change_restored",
        description="已从归档恢复任务分支",
        payload_json=json.dumps({"head_sha": head_sha}, ensure_ascii=False),
        actor="user",
    )
    return {"state": "review", "head_sha": head_sha}
