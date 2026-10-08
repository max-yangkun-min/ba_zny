"""Business handlers for chat rooms; Go owns shared rooms and broadcasts."""

from __future__ import annotations

import logging
from typing import Any, Awaitable, Callable, TypeVar

from .socketio_bridge import BusinessSocket
from pydantic import BaseModel

from blade_agent.server.deps import (
    get_chat_room_store,
    get_socketio_server,
)
from blade_agent.server.socket_schemas import (
    ChatRoomSubscribe,
    ChatRoomUnsubscribe,
)

log = logging.getLogger(__name__)

SocketPayloadT = TypeVar("SocketPayloadT", bound=BaseModel)
ValidateSocketPayload = Callable[
    [BusinessSocket, str, type[SocketPayloadT], dict[str, Any]],
    Awaitable[SocketPayloadT | None],
]


def chat_room_socket_room(room_id: str) -> str:
    return f"chat-room:{room_id}"


async def broadcast_room_message(room_id: str, view: dict[str, Any]) -> None:
    """把一条已经投影好的群消息推给在线成员。"""
    await get_socketio_server().emit(
        "room:message", view, room=chat_room_socket_room(room_id)
    )


async def broadcast_room_members_changed(room_id: str) -> None:
    """成员变动只广播事件不带名单，让客户端自己重新拉一次。

    名单带在事件里会多一条"广播的名单"和"拉到的名单"可能不一致的路径；成员变动
    本来就不频繁，多一次拉取换掉一整类不一致，划算。
    """
    payload = {"room_id": room_id}
    await get_socketio_server().emit(
        "room:members_changed", payload, room=chat_room_socket_room(room_id)
    )


async def broadcast_room_stage(room_id: str, stage: dict[str, Any] | None) -> None:
    """共享大屏换手。``stage=None`` 表示已清空。

    只广播状态不广播内容——内容就是那个协同文件，各端自己去拉。
    """
    payload = {"room_id": room_id, "stage": stage}
    await get_socketio_server().emit(
        "room:stage", payload, room=chat_room_socket_room(room_id)
    )


async def evict_user_from_room(room_id: str, user_id: str) -> None:
    """按用户移除所有网关上的观看连接，确认各在线网关执行。"""
    await get_socketio_server().evict_user(chat_room_socket_room(room_id), user_id, room_id)


def register_chat_room_socket_handlers(
    sio: BusinessSocket,
    validate_socket_payload: ValidateSocketPayload,
) -> None:
    async def require_room_member(sid: str, room_id: str) -> str | None:
        socket_session = await sio.get_session(sid)
        if not isinstance(socket_session, dict):
            return None
        user_id = socket_session.get("user_id")
        if not isinstance(user_id, str):
            return None
        store = get_chat_room_store()
        return user_id if store.is_member(room_id, user_id) else None

    @sio.on("room:subscribe")  # type: ignore[misc]
    async def chat_room_subscribe(
        sid: str, data: dict[str, Any]
    ) -> dict[str, Any] | None:
        payload = await validate_socket_payload(sio, sid, ChatRoomSubscribe, data)
        if payload is None:
            return None
        if await require_room_member(sid, payload.room_id) is None:
            await sio.emit(
                "system:error",
                {"message": "Access denied for room", "room_id": payload.room_id},
                to=sid,
            )
            return {"ok": False, "room_id": payload.room_id}
        room = chat_room_socket_room(payload.room_id)
        await sio.enter_room(sid, room)
        # 订阅时回执当前 latest_seq：客户端据此决定要不要补拉订阅之前漏掉的部分，
        # 和智能体成员用的是同一条兜底路径。
        return {
            "ok": True,
            "room_id": payload.room_id,
            "latest_seq": get_chat_room_store().latest_seq(payload.room_id),
        }

    @sio.on("room:unsubscribe")  # type: ignore[misc]
    async def chat_room_unsubscribe(
        sid: str, data: dict[str, Any]
    ) -> dict[str, Any] | None:
        payload = await validate_socket_payload(sio, sid, ChatRoomUnsubscribe, data)
        if payload is None:
            return None
        await sio.leave_room(sid, chat_room_socket_room(payload.room_id))
        return {"ok": True, "room_id": payload.room_id}

    @sio.on("room:heartbeat")  # type: ignore[misc]
    async def chat_room_heartbeat(
        sid: str, data: dict[str, Any]
    ) -> dict[str, Any] | None:
        """保留客户端现有回执；连接租约由网关统一续期。"""
        payload = await validate_socket_payload(sio, sid, ChatRoomSubscribe, data)
        if payload is None:
            return None
        return {"ok": True, "room_id": payload.room_id}
