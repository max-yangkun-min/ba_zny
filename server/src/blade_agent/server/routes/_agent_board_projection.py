"""Read models and realtime projection for Agent Board tasks."""

from __future__ import annotations

from dataclasses import asdict

from blade_agent.host.agent_board.task_workspace import TaskWorkspace

from blade_agent.host.agent_board.models import AgentBoardTask

from ..deps import get_engine, get_socketio_server, get_user_db
from ._agent_board_runtime import (
    session_display_fields,
    task_runtime_summary,
)


def agent_board_project_room(project_id: int) -> str:
    return f"agent-board:project:{project_id}"


def task_payload(task: AgentBoardTask) -> dict[str, object]:
    payload = asdict(task)
    payload.update(session_display_fields(task.session_id))
    if task.assignee_type == "agent" and task.status.value in {"ended", "archive"}:
        payload["history_available"] = bool(payload["session_status"])
        if not payload["history_available"]:
            payload["history_unavailable_reason"] = "历史会话不可用"
    payload.update(task_runtime_summary(task))
    assignee_display_name: str | None = None
    if task.assignee_type == "user" and task.assignee_user_id:
        user = get_user_db().get_by_id(task.assignee_user_id)
        if user is not None:
            assignee_display_name = user.display_name
    payload["assignee_display_name"] = assignee_display_name
    origin_owner_user_id: str | None = None
    if task.origin_session_id:
        origin_session = get_engine().session_manager.index.get(task.origin_session_id)
        if origin_session is not None:
            origin_owner_user_id = origin_session.user_id
    payload["origin_owner_user_id"] = origin_owner_user_id
    if task.status.value == "archive" and TaskWorkspace.from_json(task.execution_json).worktree_root:
        payload["workspace_cleanup_url"] = f"/api/agent-board/projects/{task.project_id}/board-tasks/{task.id}/cleanup"
    return payload


def task_payloads(tasks: list[AgentBoardTask]) -> list[dict[str, object]]:
    return [task_payload(task) for task in tasks]


async def emit_board_task_changed(
    project_id: int,
    task: AgentBoardTask,
    action: str,
) -> None:
    try:
        sio = get_socketio_server()
    except AssertionError:
        return
    await sio.emit(
        "agent-board:board-task:changed",
        {
            "project_id": project_id,
            "action": action,
            "task": task_payload(task),
        },
        room=agent_board_project_room(project_id),
    )
