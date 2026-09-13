"""Socket.IO handlers and broadcasts for group chat rooms.

See docs/specs/260901-chat-rooms/design.md.

广播和 REST 拉取用的是同一个投影（``build_room_message_view``），调用方把已经
投影好的 view 传进来——这里不再自己拼一次形状。两条通道各拼一份正是本仓库返工
最多的那类缺陷。
"""

from __future__ import annotations

import logging
from typing import Any, Awaitable, Callable, TypeVar

import socketio
from pydantic import BaseModel

from blade_agent.server.deps import get_chat_room_store, get_socketio_server
from blade_agent.server.socket_schemas import (
    ChatRoomSubscribe,
    ChatRoomUnsubscribe,
)

log = logging.getLogger(__name__)

SocketPayloadT = TypeVar("SocketPayloadT", bound=BaseModel)
ValidateSocketPayload = Callable[
    [socketio.AsyncServer, str, type[SocketPayloadT], dict[str, Any]],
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
    await get_socketio_server().emit(
        "room:members_changed",
        {"room_id": room_id},
        room=chat_room_socket_room(room_id),
    )


async def broadcast_room_stage(room_id: str, stage: dict[str, Any] | None) -> None:
    """共享大屏换手。``stage=None`` 表示已清空。

    只广播状态不广播内容——内容就是那个协同文件，各端自己去拉。
    """
    await get_socketio_server().emit(
        "room:stage",
        {"room_id": room_id, "stage": stage},
        room=chat_room_socket_room(room_id),
    )


async def evict_user_from_room(room_id: str, user_id: str) -> None:
    """把某个用户的**所有** socket 从房间踢出去。

    移除成员只改数据库 + 广播一个「名单变了」是不够的：那个人的 ``sid`` 还在
    Socket.IO 的 ``chat-room:<id>`` 里，后续每条消息和每次大屏换手照旧推给他——
    REST 已经不放行了，实时通道还在泄。

    要按 ``sid`` 一个个 ``leave_room``：一个用户可能开着多个标签页（多个 ``sid``），
    而且我们只能对着自己的 manager 查，不能要求调用方提供 ``sid``。
    """
    sio = get_socketio_server()
    room = chat_room_socket_room(room_id)
    try:
        # get_participants yield 的是 ``(sid, eio_sid)`` 二元组，不是裸 sid。
        participants = [
            sid for sid, _eio_sid in sio.manager.get_participants("/", room)
        ]
    except Exception:
        log.warning(
            "room eviction could not list participants: room=%s user=%s",
            room_id,
            user_id,
            exc_info=True,
        )
        return

    # 先认人再动手：取出属于这个用户的 sid，顺带把 session 读一次就够。
    targets: list[str] = []
    for sid in participants:
        try:
            socket_session = await sio.get_session(sid)
        except Exception:
            continue
        if isinstance(socket_session, dict) and socket_session.get("user_id") == user_id:
            targets.append(sid)

    for sid in targets:
        try:
            await sio.leave_room(sid, room)
        except Exception:
            log.warning(
                "room eviction failed for sid: room=%s sid=%s", room_id, sid,
                exc_info=True,
            )
    if targets:
        # 告诉当事人自己已经被移出，让前端立刻收尾——被踢的人本来也可能已经不在
        # 成员列表里了，不通知的话他会继续看着一个已经没有权限的界面。
        await sio.emit("room:evicted", {"room_id": room_id}, to=targets)


def register_chat_room_socket_handlers(
    sio: socketio.AsyncServer,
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
    async def chat_room_subscribe(sid: str, data: dict[str, Any]) -> dict[str, Any] | None:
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
    async def chat_room_unsubscribe(sid: str, data: dict[str, Any]) -> dict[str, Any] | None:
        payload = await validate_socket_payload(sio, sid, ChatRoomUnsubscribe, data)
        if payload is None:
            return None
        await sio.leave_room(sid, chat_room_socket_room(payload.room_id))
        return {"ok": True, "room_id": payload.room_id}
