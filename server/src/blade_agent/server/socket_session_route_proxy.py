"""Socket.IO event proxy for session-owned Blade Agent services."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field
from typing import Any

import socketio

from blade_agent.server.sdk_version import INTERNAL_CLIENT_NAME, server_version

log = logging.getLogger(__name__)
_ROUTED_DELIVERY_ACK_TIMEOUT = 30.0

_FORWARDED_EVENTS = (
    "artifact:created",
    "artifact:updated",
    "bg:started",
    "bg:tasks_completed",
    "chat:end",
    "chat:queue:updated",
    "chat:start",
    "replay:input_mismatch",
    "session:rewind",
    "session:updated",
    "skills:changed",
    "system:error",
    "system:notification",
    "task:synced",
    "task:updated",
    "turn:end",
    # Context entries travel as raw events inside this batch; they are not a
    # standalone Socket.IO event. Keep routed subscriptions on the raw channel.
    "turn:events",
    "turn:patch",
    "turn:start",
    "turn:timing",
    "workspace:files_changed",
)


@dataclass(slots=True)
class _RouteClient:
    sid: str
    session_id: str
    service_url: str
    client: socketio.AsyncClient
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    subscribed: bool = False


class SocketSessionRouteProxy:
    """Route session-scoped socket events to the service that owns the session."""

    def __init__(self) -> None:
        self._routes: dict[tuple[str, str], _RouteClient] = {}
        self._connecting: dict[tuple[str, str], asyncio.Task[_RouteClient]] = {}

    async def disconnect(self, sid: str) -> None:
        keys = self._routes.keys() | self._connecting.keys()
        await asyncio.gather(*(
            self.unsubscribe(sid=sid, session_id=key[1])
            for key in keys if key[0] == sid
        ))

    async def unsubscribe(self, *, sid: str, session_id: str) -> None:
        key = (sid, session_id)
        pending = self._connecting.pop(key, None)
        route = self._routes.pop(key, None)
        if pending is not None:
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)
        if route is not None:
            await _disconnect_route(route)

    async def subscribe(
        self,
        *,
        sio: socketio.AsyncServer,
        sid: str,
        payload: dict[str, Any],
        session_id: str,
        service_url: str,
    ) -> Any:
        route = await self._ensure_route(
            sio=sio,
            sid=sid,
            session_id=session_id,
            service_url=service_url,
        )
        async with route.lock:
            result = await route.client.call("session:subscribe", payload, timeout=30)
            route.subscribed = True
            return result

    async def chat_send(
        self,
        *,
        sio: socketio.AsyncServer,
        sid: str,
        payload: dict[str, Any],
        session_id: str,
        service_url: str,
    ) -> Any:
        route = await self._ensure_route(
            sio=sio,
            sid=sid,
            session_id=session_id,
            service_url=service_url,
        )
        async with route.lock:
            await self._ensure_subscribed_locked(route)
            return await route.client.call("chat:send", payload, timeout=30)

    async def chat_stop(
        self,
        *,
        sio: socketio.AsyncServer,
        sid: str,
        payload: dict[str, Any],
        session_id: str,
        service_url: str,
    ) -> Any:
        route = await self._ensure_route(
            sio=sio,
            sid=sid,
            session_id=session_id,
            service_url=service_url,
        )
        async with route.lock:
            return await route.client.call("chat:stop", payload, timeout=30)

    async def queue_command(
        self,
        *,
        sio: socketio.AsyncServer,
        sid: str,
        event: str,
        payload: dict[str, Any],
        session_id: str,
        service_url: str,
    ) -> Any:
        """把一条 ``chat:queue:*`` 命令转发给会话 owner 并返回它的 ack。

        队列命令都是"校验 + 委托同一个服务"，逐个写一份转发方法只会让新增命令
        必须记得同时改两处。
        """
        route = await self._ensure_route(
            sio=sio,
            sid=sid,
            session_id=session_id,
            service_url=service_url,
        )
        async with route.lock:
            await self._ensure_subscribed_locked(route)
            return await route.client.call(event, payload, timeout=30)

    async def _ensure_subscribed(self, route: _RouteClient) -> None:
        async with route.lock:
            await self._ensure_subscribed_locked(route)

    async def _ensure_subscribed_locked(self, route: _RouteClient) -> None:
        if route.subscribed:
            return
        await route.client.call(
            "session:subscribe",
            {"session_id": route.session_id, "event_format": "raw"},
            timeout=30,
        )
        route.subscribed = True

    async def _ensure_route(
        self,
        *,
        sio: socketio.AsyncServer,
        sid: str,
        session_id: str,
        service_url: str,
    ) -> _RouteClient:
        key = (sid, session_id)
        pending = self._connecting.get(key)
        if pending is not None:
            route = await asyncio.shield(pending)
            if route.service_url == service_url:
                return route
            if self._connecting.get(key) is pending:
                self._connecting.pop(key)
            return await self._ensure_route(
                sio=sio, sid=sid, session_id=session_id, service_url=service_url,
            )
        route = self._routes.get(key)
        if route is not None and route.client.connected and route.service_url == service_url:
            return route
        pending = asyncio.create_task(self._connect_route(
            sio=sio, sid=sid, session_id=session_id, service_url=service_url,
            previous=self._routes.get(key),
        ))
        # Publish before the first await: subscribe and queue queries arrive together.
        self._connecting[key] = pending

        def finished(task: asyncio.Task[_RouteClient]) -> None:
            if self._connecting.get(key) is task:
                self._connecting.pop(key)
            # A caller may have been cancelled while the shared connection continued.
            if not task.cancelled():
                task.exception()

        pending.add_done_callback(finished)
        return await asyncio.shield(pending)

    async def _connect_route(
        self, *, sio: socketio.AsyncServer, sid: str, session_id: str,
        service_url: str, previous: _RouteClient | None,
    ) -> _RouteClient:
        if previous is not None:
            await _disconnect_route(previous)

        token = await _socket_auth_token(sio, sid)
        if token is None:
            raise RuntimeError("missing socket auth token for session route proxy")

        client = socketio.AsyncClient(reconnection=False)
        route = _RouteClient(sid=sid, session_id=session_id, service_url=service_url, client=client)
        self._bind_forwarders(sio, route)
        try:
            await client.connect(
                service_url,
                auth={
                    "token": token,
                    "sdk": INTERNAL_CLIENT_NAME,
                    "sdk_version": server_version(),
                },
                socketio_path="socket.io",
                wait_timeout=10,
            )
            if not sio.manager.is_connected(sid, "/"):
                raise ConnectionError("browser disconnected during session route connection")
        except BaseException:
            # Engine.IO may already be connected before the Socket.IO namespace is.
            await _disconnect_route(route)
            raise
        self._routes[(sid, session_id)] = route
        log.info(
            "socket session route upstream connected sid=%s session=%s target=%s",
            sid,
            session_id,
            service_url,
        )
        return route

    def _bind_forwarders(self, sio: socketio.AsyncServer, route: _RouteClient) -> None:
        for event in _FORWARDED_EVENTS:

            async def forward(data: Any = None, event_name: str = event) -> Any:
                if event_name != "turn:events" or not _needs_delivery_ack(data):
                    await sio.emit(event_name, data, to=route.sid)
                    return None

                received: asyncio.Future[tuple[Any, ...]] = (
                    asyncio.get_running_loop().create_future()
                )

                def acknowledge(*args: Any) -> None:
                    if not received.done():
                        received.set_result(args)

                await sio.emit(event_name, data, to=route.sid, callback=acknowledge)
                try:
                    args = await asyncio.wait_for(
                        received, timeout=_ROUTED_DELIVERY_ACK_TIMEOUT
                    )
                except TimeoutError:
                    log.warning(
                        "routed turn delivery acknowledgement timed out: session=%s sid=%s",
                        route.session_id,
                        route.sid,
                    )
                    raise
                if len(args) == 1:
                    return args[0]
                return args or None

            route.client.on(event, handler=forward)


def _needs_delivery_ack(data: Any) -> bool:
    if not isinstance(data, dict):
        return False
    events = data.get("events")
    if not isinstance(events, list):
        return False
    return any(
        isinstance(event, dict)
        and isinstance(event.get("payload"), dict)
        and isinstance(
            event["payload"].get("_provider_observed_monotonic_ns"), int
        )
        for event in events
    )


async def _socket_auth_token(sio: socketio.AsyncServer, sid: str) -> str | None:
    socket_session = await sio.get_session(sid)
    if not isinstance(socket_session, dict):
        return None
    token = socket_session.get("auth_token")
    return token if isinstance(token, str) and token.strip() else None


async def _disconnect_route(route: _RouteClient) -> None:
    try:
        await route.client.disconnect()
    except Exception:
        log.debug(
            "socket route upstream disconnect failed: sid=%s session=%s target=%s",
            route.sid,
            route.session_id,
            route.service_url,
            exc_info=True,
        )
