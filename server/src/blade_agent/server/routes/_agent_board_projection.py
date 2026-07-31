"""Read models and realtime projection for Agent Board tasks."""

from __future__ import annotations

from dataclasses import asdict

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
    payload.update(task_runtime_summary(task))
    # 指派给用户时，带上 display_name（可中文）供前端优先显示；assignee_name 仍是
    # 稳定的 username handle。
    assignee_display_name: str | None = None
    if task.assignee_type == "user" and task.assignee_user_id:
        user = get_user_db().get_by_id(task.assignee_user_id)
        if user is not None:
            assignee_display_name = user.display_name
    payload["assignee_display_name"] = assignee_display_name
    # origin 会话的拥有者：谁派发的任务谁负责确认，前端据此把「待确认」绑到登录用户。
    origin_owner_user_id: str | None = None
    if task.origin_session_id:
        origin_session = get_engine().session_manager.index.get(task.origin_session_id)
        if origin_session is not None:
            origin_owner_user_id = origin_session.user_id
    payload["origin_owner_user_id"] = origin_owner_user_id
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
