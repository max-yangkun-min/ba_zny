from __future__ import annotations

from typing import Any, Awaitable, Callable, TypeVar

from .socketio_bridge import BusinessSocket
from pydantic import BaseModel

from blade_agent.server.deps import get_agent_board_store
from blade_agent.server.routes._agent_board_projection import (
    agent_board_project_room,
)
from blade_agent.server.socket_schemas import (
    AgentBoardProjectSubscribe,
    AgentBoardProjectUnsubscribe,
)

SocketPayloadT = TypeVar("SocketPayloadT", bound=BaseModel)
ValidateSocketPayload = Callable[
    [BusinessSocket, str, type[SocketPayloadT], dict[str, Any]],
    Awaitable[SocketPayloadT | None],
]


def register_agent_board_socket_handlers(
    sio: BusinessSocket,
    validate_socket_payload: ValidateSocketPayload,
) -> None:
    async def require_project_member(sid: str, project_id: int) -> str | None:
        socket_session = await sio.get_session(sid)
        if not isinstance(socket_session, dict):
            return None
        user_id = socket_session.get("user_id")
        if not isinstance(user_id, str):
            return None
        project = get_agent_board_store().get_for_member(project_id, user_id)
        return user_id if project is not None else None

    @sio.on("agent-board:project:subscribe")  # type: ignore[misc]
    async def agent_board_project_subscribe(
        sid: str, data: dict[str, Any]
    ) -> dict[str, Any] | None:
        payload = await validate_socket_payload(
            sio, sid, AgentBoardProjectSubscribe, data
        )
        if payload is None:
            return None
        if await require_project_member(sid, payload.project_id) is None:
            await sio.emit(
                "system:error",
                {
                    "message": "Access denied for project",
                    "project_id": payload.project_id,
                },
                to=sid,
            )
            return {"ok": False, "message": "Access denied for project"}
        room = agent_board_project_room(payload.project_id)
        await sio.enter_room(sid, room)
        return {"ok": True, "project_id": payload.project_id, "room": room}

    @sio.on("agent-board:project:unsubscribe")  # type: ignore[misc]
    async def agent_board_project_unsubscribe(sid: str, data: dict[str, Any]) -> None:
        payload = await validate_socket_payload(
            sio, sid, AgentBoardProjectUnsubscribe, data
        )
        if payload is None:
            return
        await sio.leave_room(sid, agent_board_project_room(payload.project_id))
