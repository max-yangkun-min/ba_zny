"""会话消息队列的 Socket.IO 命令。

这里的每一个处理器都只做三件事：校验载荷、鉴权与 owner 路由、把请求交给
:class:`SessionMessageQueueService`。状态机、冲突判定与广播全在服务里——Socket 与
将来可能出现的其他传输必须委托同一个实现，不能各自做状态转换。
"""

from __future__ import annotations

import logging
from typing import Any

from .socketio_bridge import BusinessSocket

from blade_agent.host.runner_port import RunTicket

from blade_agent.server.deps import get_session_message_queue
from blade_agent.server.session_message_queue import QueueConflict, QueueSnapshot
from blade_agent.server.socket_session_route_proxy import (
    is_route_socket_closed,
    route_failure_reply,
)
from blade_agent.server.socket_schemas import (
    ChatAppend,
    ChatQueueCancel,
    ChatQueueDeliver,
    ChatQueueList,
    ChatQueueReorder,
    ChatQueueResume,
    ChatQueueUpdate,
)

log = logging.getLogger(__name__)


def _ack(snapshot: QueueSnapshot) -> dict[str, Any]:
    return {"status": "ok", **snapshot.to_payload()}


def _conflict_ack(exc: QueueConflict) -> dict[str, Any]:
    return {"status": "conflict", "message": str(exc), **exc.snapshot.to_payload()}


def _error_ack(message: str) -> dict[str, Any]:
    return {"status": "error", "message": message}


def register_queue_handlers(
    sio: BusinessSocket, *, validate_socket_payload: Any
) -> None:
    """注册 ``chat:queue:*`` 命令，并把服务接回 socket 层。"""
    # 通过模块对象调用（而不是 from ... import 名字），测试才能在
    # ``register_handlers`` 之后替换鉴权/路由实现。
    from blade_agent.server import socketio_handlers

    queue_service = get_session_message_queue()

    async def _session_has_active_run(session_id: str) -> bool:
        # Background tasks are only observers; cross-worker runner state is
        # authoritative even after this process loses its local observer.
        engine = socketio_handlers.get_engine()
        return await engine.has_running_chat(session_id)

    queue_service.set_run_active_resolver(_session_has_active_run)

    async def _run_id(session_id: str) -> str | None:
        state = await socketio_handlers.get_engine().runner.state(session_id)
        return state.run_id if state.running else None

    async def _send_input(session_id: str, run_id: str, item_id: str, content: str) -> None:
        await socketio_handlers.get_engine().runner.append_input(
            RunTicket(session_id, run_id), content, command_id=item_id,
        )

    async def _reconcile_receipts(session_id: str) -> None:
        await socketio_handlers.get_engine().runner.client.request(
            "maintenance/consume-session", {"session_id": session_id},
        )

    queue_service.set_runner_delivery(_run_id, _send_input, _reconcile_receipts)

    async def _broadcast(snapshot: QueueSnapshot) -> None:
        # 只发 owner 房间：等待消息是用户自己的草稿，共享查看者不该看到。
        await sio.emit(
            "chat:queue:updated", snapshot.to_payload(), room=snapshot.session_id
        )

    queue_service.set_broadcaster(_broadcast)

    async def _guard(sid: str, session_id: str) -> dict[str, Any] | None:
        """返回错误 ack 表示拒绝；None 表示可以继续。"""
        if not await socketio_handlers._require_session_owner(sio, sid, session_id):
            # 共享查看者订阅时也会自动请求队列快照。拒绝只走 ack：额外的
            # system:error 会把正常的只读会话误标为失败。
            return _error_ack("Access denied")
        if not await socketio_handlers._license_ok(sio, sid):
            await sio.emit(
                "system:error",
                {"message": "证书校验失败：证书无效或已过期", "session_id": session_id},
                to=sid,
            )
            return _error_ack("证书校验失败：证书无效或已过期")
        return None

    async def _route_to_owner(
        *,
        sid: str,
        event: str,
        session_id: str,
        payload: dict[str, Any],
    ) -> dict[str, Any] | None:
        """非本实例拥有的会话转发给 owner；本地会话返回 None 继续本地执行。"""
        owned_here, owner_service_url = (
            await socketio_handlers._is_session_owned_by_current_service(session_id)
        )
        if owned_here:
            socketio_handlers.log_socket_session_route(
                event=event,
                session_id=session_id,
                owner_service_url=owner_service_url,
                action="local",
                sid=sid,
            )
            return None
        socketio_handlers.log_socket_session_route(
            event=event,
            session_id=session_id,
            owner_service_url=owner_service_url,
            action="proxy",
            sid=sid,
        )
        if owner_service_url is None:
            await sio.emit(
                "system:error",
                {
                    "message": "Session route owner is unknown",
                    "session_id": session_id,
                    "route": {
                        "session_id": session_id,
                        "service_url": owner_service_url,
                    },
                },
                to=sid,
            )
            return _error_ack("Session route owner is unknown")
        try:
            result = (
                await socketio_handlers.get_socket_session_route_proxy().queue_command(
                    sio=sio,
                    sid=sid,
                    event=event,
                    payload=payload,
                    session_id=session_id,
                    service_url=owner_service_url,
                )
            )
        except Exception as exc:
            reply = route_failure_reply(exc)
            if is_route_socket_closed(exc):
                log.debug(
                    "socket session route %s skipped: sid=%s session=%s socket already closed",
                    event,
                    sid,
                    session_id,
                )
            else:
                log.warning(
                    "socket session route %s failed: sid=%s session=%s owner=%s reason=%s error=%s",
                    event,
                    sid,
                    session_id,
                    owner_service_url,
                    getattr(exc, "reason", "unexpected"),
                    exc,
                    exc_info=True,
                )
                await sio.emit(
                    "system:error",
                    {
                        **reply,
                        "session_id": session_id,
                        "route": {
                            "session_id": session_id,
                            "service_url": owner_service_url,
                        },
                    },
                    to=sid,
                )
            return {"status": "error", **reply}
        return (
            result
            if isinstance(result, dict)
            else _error_ack("未收到会话服务确认，请重试")
        )

    async def _run_command(
        sid: str,
        data: dict[str, Any],
        *,
        event: str,
        model: Any,
        payload_data: dict[str, Any] | None = None,
        action: Any = None,
    ) -> dict[str, Any]:
        """校验 → 鉴权 → 路由 → 委托服务，四步对所有队列命令都一致。"""
        payload = await validate_socket_payload(sio, sid, model, data)
        if payload is None:
            return _error_ack("Invalid payload")
        session_id = payload.session_id
        denied = await _guard(sid, session_id)
        if denied is not None:
            return denied
        routed = await _route_to_owner(
            sid=sid,
            event=event,
            session_id=session_id,
            payload=payload_data if payload_data is not None else data,
        )
        if routed is not None:
            return routed
        try:
            if action is None:
                return _ack(queue_service.snapshot(session_id))
            return _ack(await action(payload))
        except QueueConflict as exc:
            return _conflict_ack(exc)
        except Exception as exc:
            log.warning(
                "queue command %s failed: session=%s", event, session_id, exc_info=True
            )
            return _error_ack(str(exc) or "队列操作失败")

    @sio.on("chat:queue:list")  # type: ignore[misc]
    async def chat_queue_list(sid: str, data: dict[str, Any]) -> dict[str, Any]:
        return await _run_command(
            sid, data, event="chat:queue:list", model=ChatQueueList
        )

    @sio.on("chat:append")  # type: ignore[misc]
    async def chat_append(sid: str, data: dict[str, Any]) -> dict[str, Any]:
        """入队一条等待消息。运行中默认排队；空闲时由调度器立刻启动同一轮。"""

        async def enqueue(payload: ChatAppend) -> QueueSnapshot:
            return await queue_service.enqueue(
                payload.session_id,
                payload.message,
                client_request_id=payload.client_request_id,
            )

        return await _run_command(
            sid, data, event="chat:append", model=ChatAppend, action=enqueue
        )

    @sio.on("chat:queue:update")  # type: ignore[misc]
    async def chat_queue_update(sid: str, data: dict[str, Any]) -> dict[str, Any]:
        async def update(payload: ChatQueueUpdate) -> QueueSnapshot:
            return await queue_service.update_content(
                payload.session_id,
                payload.item_id,
                expected_version=payload.expected_version,
                content=payload.message,
            )

        return await _run_command(
            sid, data, event="chat:queue:update", model=ChatQueueUpdate, action=update
        )

    @sio.on("chat:queue:reorder")  # type: ignore[misc]
    async def chat_queue_reorder(sid: str, data: dict[str, Any]) -> dict[str, Any]:
        async def reorder(payload: ChatQueueReorder) -> QueueSnapshot:
            return await queue_service.reorder(
                payload.session_id,
                expected_revision=payload.expected_revision,
                ordered_ids=payload.ordered_ids,
            )

        return await _run_command(
            sid,
            data,
            event="chat:queue:reorder",
            model=ChatQueueReorder,
            action=reorder,
        )

    @sio.on("chat:queue:cancel")  # type: ignore[misc]
    async def chat_queue_cancel(sid: str, data: dict[str, Any]) -> dict[str, Any]:
        async def cancel(payload: ChatQueueCancel) -> QueueSnapshot:
            return await queue_service.cancel(
                payload.session_id,
                payload.item_id,
                expected_version=payload.expected_version,
            )

        return await _run_command(
            sid, data, event="chat:queue:cancel", model=ChatQueueCancel, action=cancel
        )

    @sio.on("chat:queue:deliver")  # type: ignore[misc]
    async def chat_queue_deliver(sid: str, data: dict[str, Any]) -> dict[str, Any]:
        """立即补充：交给当前运行在下一个接收点消费，不停止任务也不另起一轮。"""

        async def deliver(payload: ChatQueueDeliver) -> QueueSnapshot:
            return await queue_service.deliver(
                payload.session_id,
                payload.item_id,
                expected_version=payload.expected_version,
            )

        return await _run_command(
            sid,
            data,
            event="chat:queue:deliver",
            model=ChatQueueDeliver,
            action=deliver,
        )

    @sio.on("chat:queue:resume")  # type: ignore[misc]
    async def chat_queue_resume(sid: str, data: dict[str, Any]) -> dict[str, Any]:
        """继续执行：清除暂停并按当前顺序恢复逐条接续。"""

        async def resume(payload: ChatQueueResume) -> QueueSnapshot:
            return await queue_service.resume(payload.session_id)

        return await _run_command(
            sid, data, event="chat:queue:resume", model=ChatQueueResume, action=resume
        )


__all__ = ["register_queue_handlers"]
