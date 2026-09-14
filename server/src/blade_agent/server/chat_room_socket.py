"""Socket.IO handlers and broadcasts for group chat rooms.

See docs/specs/260901-chat-rooms/design.md and
``docs/specs/260913-cross-worker-room-fanout/design.md``.

广播和 REST 拉取用的是同一个投影（``build_room_message_view``），调用方把已经
投影好的 view 传进来——这里不再自己拼一次形状。两条通道各拼一份正是本仓库返工
最多的那类缺陷。

广播分两段：**先本进程 emit，再转给其他 worker**。顺序是有意的——本进程的接收者
最早拿到且不受远端故障影响（见扇出设计的 I1/I3），远端投递失败只记日志。
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Awaitable, Callable, TypeVar

import socketio
from pydantic import BaseModel

from blade_agent.server.deps import (
    get_chat_room_store,
    get_room_subscription_registry,
    get_socketio_server,
)
from blade_agent.server.room_fanout import RoomFanout, current_service_url
from blade_agent.server.room_subscriptions import LocalRoomSubscriptions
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

# 本 worker 自己的订阅记录。进程内即可：它只描述本进程的 socket
# （Socket.IO 在断开时会先清房间归属，我们的 handler 已经查不到了）。
_local_subscriptions = LocalRoomSubscriptions()
_fanout = RoomFanout()


def local_subscriptions() -> LocalRoomSubscriptions:
    return _local_subscriptions


def chat_room_socket_room(room_id: str) -> str:
    return f"chat-room:{room_id}"


def _registry():  # noqa: ANN202 - 类型由 deps 提供，避免 import 环
    return get_room_subscription_registry()


async def register_room_subscription(
    *, sid: str, room_id: str, user_id: str
) -> None:
    """记下这个 worker 有该房间的订阅者。

    只有第一个持有者才写共享表：同一用户在同一 worker 上开多个标签页时，
    登记行只有一行，注销要等引用计数归零（见 LocalRoomSubscriptions）。
    """
    from .room_fanout import fanout_enabled

    if not fanout_enabled():
        return
    first = _local_subscriptions.track(sid=sid, room_id=room_id, user_id=user_id)
    if not first:
        return
    registry = _registry()
    if registry is None:
        return
    try:
        await asyncio.to_thread(
            registry.register,
            room_id=room_id,
            user_id=user_id,
            service_url=current_service_url(),
        )
    except Exception:
        log.warning(
            "room subscription register failed: room=%s user=%s",
            room_id,
            user_id,
            exc_info=True,
        )


async def release_room_subscription(
    *, sid: str, room_id: str, user_id: str
) -> None:
    """注销一条订阅；引用计数归零才删共享行。"""
    last = _local_subscriptions.release(sid=sid, room_id=room_id, user_id=user_id)
    if not last:
        return
    await _delete_registry_rows(room_id=room_id, user_id=user_id)


async def release_sid_subscriptions(*, sid: str, user_id: str) -> None:
    """socket 断开时清理它占用的登记。

    Socket.IO 在调这个 handler 之前已经清掉房间归属，所以“它订阅过哪些房间”
    只能从本进程的记录里读。多个标签页共用的房间不会被误删——
    ``release_sid`` 只返回“这个 sid 是最后一个持有者”的那些。
    """
    rooms = _local_subscriptions.release_sid(sid=sid, user_id=user_id)
    for room_id in rooms:
        await _delete_registry_rows(room_id=room_id, user_id=user_id)


async def _delete_registry_rows(*, room_id: str, user_id: str) -> None:
    registry = _registry()
    if registry is None:
        return
    try:
        await asyncio.to_thread(
            registry.unregister,
            room_id=room_id,
            user_id=user_id,
            service_url=current_service_url(),
        )
    except Exception:
        log.warning(
            "room subscription unregister failed: room=%s user=%s",
            room_id,
            user_id,
            exc_info=True,
        )


async def _heartbeat_room_subscription(
    *, sid: str, room_id: str, user_id: str
) -> None:
    """续期；对已经不在的表行是 no-op（不复活表里已经不存在的订阅）。"""
    from .room_fanout import fanout_enabled

    if not fanout_enabled():
        return
    if room_id not in _local_subscriptions.subscribed_rooms(sid):
        return
    registry = _registry()
    if registry is None:
        return
    try:
        await asyncio.to_thread(
            registry.heartbeat,
            room_id=room_id,
            user_id=user_id,
            service_url=current_service_url(),
        )
    except Exception:
        log.warning(
            "room subscription heartbeat failed: room=%s user=%s",
            room_id,
            user_id,
            exc_info=True,
        )


async def broadcast_room_message(room_id: str, view: dict[str, Any]) -> None:
    """把一条已经投影好的群消息推给在线成员。"""
    await get_socketio_server().emit(
        "room:message", view, room=chat_room_socket_room(room_id)
    )
    await _fanout.publish(room_id, "room:message", view)


async def broadcast_room_members_changed(room_id: str) -> None:
    """成员变动只广播事件不带名单，让客户端自己重新拉一次。

    名单带在事件里会多一条"广播的名单"和"拉到的名单"可能不一致的路径；成员变动
    本来就不频繁，多一次拉取换掉一整类不一致，划算。
    """
    payload = {"room_id": room_id}
    await get_socketio_server().emit(
        "room:members_changed", payload, room=chat_room_socket_room(room_id)
    )
    await _fanout.publish(room_id, "room:members_changed", payload)


async def broadcast_room_stage(room_id: str, stage: dict[str, Any] | None) -> None:
    """共享大屏换手。``stage=None`` 表示已清空。

    只广播状态不广播内容——内容就是那个协同文件，各端自己去拉。
    """
    payload = {"room_id": room_id, "stage": stage}
    await get_socketio_server().emit(
        "room:stage", payload, room=chat_room_socket_room(room_id)
    )
    await _fanout.publish(room_id, "room:stage", payload)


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
        # 被踢的是本进程的 socket，登记表也要跟着收——否则后续事件还会白白转到
        # 这个 worker 来（那边已经没人了）。
        for sid in targets:
            _local_subscriptions.forget_sid(sid)
        registry = _registry()
        if registry is not None:
            try:
                await asyncio.to_thread(
                    registry.unregister,
                    room_id=room_id,
                    user_id=user_id,
                    service_url=current_service_url(),
                )
            except Exception:
                log.warning(
                    "room eviction could not update the registry: room=%s user=%s",
                    room_id,
                    user_id,
                    exc_info=True,
                )
        await _fanout.publish(room_id, "room:evicted", {"room_id": room_id})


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
        user_id = (await sio.get_session(sid) or {}).get("user_id")
        if isinstance(user_id, str):
            await register_room_subscription(
                sid=sid, room_id=payload.room_id, user_id=user_id
            )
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
        user_id = (await sio.get_session(sid) or {}).get("user_id")
        if isinstance(user_id, str):
            await release_room_subscription(
                sid=sid, room_id=payload.room_id, user_id=user_id
            )
        return {"ok": True, "room_id": payload.room_id}

    @sio.on("room:heartbeat")  # type: ignore[misc]
    async def chat_room_heartbeat(sid: str, data: dict[str, Any]) -> dict[str, Any] | None:
        """续期当前 worker 的登记行。

        客户端不必定期发：订阅回执与每次收到房间事件都可以顺手带上。
        """
        payload = await validate_socket_payload(sio, sid, ChatRoomSubscribe, data)
        if payload is None:
            return None
        user_id = (await sio.get_session(sid) or {}).get("user_id")
        if isinstance(user_id, str):
            await _heartbeat_room_subscription(
                sid=sid, room_id=payload.room_id, user_id=user_id
            )
        return {"ok": True, "room_id": payload.room_id}
