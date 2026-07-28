"""Read models and realtime projection for Agent Board tasks."""

from __future__ import annotations

from dataclasses import asdict

from blade_agent.host.agent_board.models import AgentBoardTask

from ..deps import get_socketio_server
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
