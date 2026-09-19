"""Socket.IO event proxy for session-owned Blade Agent services."""

from __future__ import annotations

import asyncio
import logging
import math
import time
from dataclasses import dataclass, field
from typing import Any

import socketio
from socketio.exceptions import BadNamespaceError
from socketio.exceptions import ConnectionError as SocketIOConnectionError
from socketio.exceptions import TimeoutError as SocketIOTimeoutError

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


# 路由失败原因。同一个 "Session owner service unavailable" 曾经盖住几类完全不同的
# 失败，线上只能翻 traceback 才能分清"慢"和"没了"：
#   owner_timeout       —— 请求已经发出，owner 30 秒没 ack（可能只是慢，可重试）
#   owner_unreachable   —— 上游连接没建立起来（端口没人听、握手一直没完成）
#   owner_rejected      —— owner 明确拒绝了命名空间握手（鉴权/准入）
#   owner_busy          —— owner 暂时忙（429 auth_busy），稍后会好，不是永久拒绝
#   missing_auth_token  —— 本地 socket session 里没有 auth token（代码问题）
#   route_broken        —— 路由对象还在、底层连接已断（包根本没发出去）
#   socket_closed       —— 浏览器已经断开，没有人需要被通知
REASON_OWNER_TIMEOUT = "owner_timeout"
REASON_OWNER_UNREACHABLE = "owner_unreachable"
REASON_OWNER_REJECTED = "owner_rejected"
REASON_OWNER_BUSY = "owner_busy"
REASON_MISSING_AUTH_TOKEN = "missing_auth_token"
REASON_ROUTE_BROKEN = "route_broken"
REASON_SOCKET_CLOSED = "socket_closed"

#: owner 用这个 code 表示"刚重启/正在刷新，稍后重试"（AuthRefreshBusy 的
#: socketio_error()）。SDK 侧也只对这个 code 做重试（shared/auth-busy.ts）。
_AUTH_BUSY_CODE = "auth_busy"

# 这些 message 会经 system:error / ack 原样落到会话错误提示上，面向的是财务、法务等
# 非技术用户；只说"发生了什么、下一步做什么"。端口、握手、凭据这类排障细节只进
# code 与服务端日志（SessionRouteError 的 message），不要出现在用户可见文案里。
_GENERIC_UNAVAILABLE_MESSAGE = "服务暂时不可用，请稍后重试。"
_ROUTE_FAILURE_MESSAGES = {
    REASON_OWNER_TIMEOUT: "本次操作超时，请重试。",
    REASON_OWNER_UNREACHABLE: "会话暂时无法连接，请稍后重试。",
    REASON_OWNER_REJECTED: "当前会话暂时无法打开，请联系管理员。",
    REASON_OWNER_BUSY: "会话正在恢复，请稍后重试。",
    REASON_MISSING_AUTH_TOKEN: "登录状态已失效，请刷新页面后重试。",
    REASON_ROUTE_BROKEN: "连接已中断，请重新发送。",
    REASON_SOCKET_CLOSED: "会话已关闭。",
}
# 重试只对"确定没送达 owner"的失败开放。owner_timeout 不在其中：owner 可能已经收到
# 并开始执行，重发 chat:send 这类非幂等命令会让它跑两遍，宁可把原因交给上层。
# owner_busy 是临时状态（owner 刚重启），且连接根本没建立、重试不会重复执行。
_RETRYABLE_FAILURES = frozenset(
    {REASON_ROUTE_BROKEN, REASON_OWNER_UNREACHABLE, REASON_OWNER_BUSY}
)

# 调用方愿意等多久的默认值（秒）。重试必须在这个预算内完成。
#
# chat:send 的 SDK 等 30 秒，是现有最大的一个；队列命令 10 秒，session:subscribe
# 只有 5 秒。取最小值会掐掉本可以成功的重试，取最大值会让短超时的调用方白等——
# 所以不取一个统一值，而是让每个入口按各自的 ack 超时传预算。
DEFAULT_CALL_DEADLINE_SECONDS = 30.0
#: owner 调用的单次默认超时（秒）。实际上会被封顶到调用方剩余预算以内。
_CALL_TIMEOUT_SECONDS = 30
#: 建连阶段的单次 wait_timeout 上限（秒，桩里要求 int）。实际单次尝试会封顶到
#: 调用方剩余预算以内，不至于首次尝试就吃掉整个预算。
_CONNECT_WAIT_TIMEOUT_SECONDS = 10
#: 重试至少要留出的时间；比这少就不值得再建一次连了。
_MIN_RETRY_BUDGET_SECONDS = 1.0


class SessionRouteError(RuntimeError):
    """一条被路由的调用没能送到会话 owner；``reason`` 是机器可读的失败原因。"""

    def __init__(
        self, reason: str, message: str, *, retry_after: float | None = None
    ) -> None:
        super().__init__(message)
        self.reason = reason
        #: owner 告知的等待时长（秒），目前只有 auth_busy 会给。立即重试会落在
        #: 同一个容量窗口里再次被拒，所以重试前要等这么久。
        self.retry_after = retry_after


def route_failure_reply(error: BaseException) -> dict[str, Any]:
    """路由失败在 ack / ``system:error`` 里回给客户端的字段。

    ``code`` 让 SDK 按原因决定要不要重试；认不出的异常回落到既有通用文案，不改变
    原有的对外行为。
    """
    reason = getattr(error, "reason", None)
    if not isinstance(reason, str) or reason not in _ROUTE_FAILURE_MESSAGES:
        return {"message": _GENERIC_UNAVAILABLE_MESSAGE}
    return {"message": _ROUTE_FAILURE_MESSAGES[reason], "code": reason}


def is_route_socket_closed(error: BaseException) -> bool:
    """浏览器已经断开：没有人可通知，调用方应静默返回而不是记 WARNING。"""
    return getattr(error, "reason", None) == REASON_SOCKET_CLOSED


def _retryable_route_failure(failure: SessionRouteError) -> bool:
    return failure.reason in _RETRYABLE_FAILURES


def _remaining_seconds(deadline: float) -> float:
    """距 deadline 还剩多少秒（可为负）。

    每个子步骤都现取一次：建连、等锁、订阅、owner 调用共用同一个 deadline，
    而不是各自预取一个满额超时。
    """
    return deadline - time.monotonic()


def _remaining_timeout(deadline: float) -> int:
    """剩余预算的整秒数，至少 1（socketio 的 timeout 只接受 int）。"""
    return max(1, math.ceil(_remaining_seconds(deadline)))


def _retry_budget_allows(deadline: float) -> bool:
    """剩余预算够不够再建一次连。

    不够时宁可不重试：客户端那边早就超时并丢弃了 ack，重试只会在无人接收的
    情况下把订阅/队列改掉，然后服务端日志和用户看到的现象对不上。

    单次尝试的 wait_timeout 会被封顶到剩余预算以内（见 `_call`），所以这里只
    要还有一点时间就值得再试一次；留给建连至少 1 秒。
    """
    return _remaining_seconds(deadline) >= _MIN_RETRY_BUDGET_SECONDS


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
        return await self._call(
            sio=sio,
            sid=sid,
            session_id=session_id,
            service_url=service_url,
            event="session:subscribe",
            payload=payload,
            ensure_subscribed=False,
            mark_subscribed=True,
            # SDK 对 session:subscribe 只等 5 秒。
            deadline_seconds=5.0,
        )

    async def chat_send(
        self,
        *,
        sio: socketio.AsyncServer,
        sid: str,
        payload: dict[str, Any],
        session_id: str,
        service_url: str,
    ) -> Any:
        return await self._call(
            sio=sio,
            sid=sid,
            session_id=session_id,
            service_url=service_url,
            event="chat:send",
            payload=payload,
            ensure_subscribed=True,
        )

    async def chat_stop(
        self,
        *,
        sio: socketio.AsyncServer,
        sid: str,
        payload: dict[str, Any],
        session_id: str,
        service_url: str,
    ) -> Any:
        return await self._call(
            sio=sio,
            sid=sid,
            session_id=session_id,
            service_url=service_url,
            event="chat:stop",
            payload=payload,
            ensure_subscribed=False,
        )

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
        return await self._call(
            sio=sio,
            sid=sid,
            session_id=session_id,
            service_url=service_url,
            event=event,
            payload=payload,
            ensure_subscribed=True,
            # SDK 对队列命令只等 10 秒。
            deadline_seconds=10.0,
        )

    async def _call(
        self,
        *,
        sio: socketio.AsyncServer,
        sid: str,
        session_id: str,
        service_url: str,
        event: str,
        payload: dict[str, Any],
        ensure_subscribed: bool,
        mark_subscribed: bool = False,
        # 调用方愿意等多久（秒）；重试必须在这个预算内完成。
        deadline_seconds: float = DEFAULT_CALL_DEADLINE_SECONDS,
    ) -> Any:
        """建路由 → （必要时先订阅）→ 调一次 owner；可重试的失败重试一次。

        重试前会把坏路由摘掉，所以下一轮会重新建连——上游被断后不必等用户再发一次
        请求才自愈。

        但重试不得跑过调用方的 deadline：单次建连 wait_timeout 就吃掉 10 秒，
        session:subscribe 的 SDK 只等 5 秒——无约束地再连一次的话，客户端早就
        报失败并丢弃 ack，服务端却在之后才完成订阅/改队列，两边各说各话。剩余
        预算不够重试时直接回失败，让客户端拿到明确原因而不是干等超时。
        """
        deadline = time.monotonic() + deadline_seconds
        attempt = 0
        while True:
            failure: SessionRouteError | None = None
            route: _RouteClient | None = None
            # 整个尝试（建连 + 订阅 + owner 调用 + 等锁）共用这一个 deadline：
            # 每一步都只能花"剩下多少",而不是各自预取一个完整超时。三处各拿一次
            # 满额的话，10 秒的队列请求最坏能跑 30 秒，早就越过 SDK 丢弃 ack 的
            # 时刻——服务端会在无人接收的情况下把订阅/队列改掉。
            remaining = _remaining_seconds(deadline)
            if remaining <= 0:
                raise SessionRouteError(
                    REASON_OWNER_TIMEOUT,
                    "session route call exceeded the caller deadline",
                )
            attempt_timeout = max(1, min(_CONNECT_WAIT_TIMEOUT_SECONDS, _remaining_timeout(deadline)))
            try:
                route = await self._ensure_route(
                    sio=sio,
                    sid=sid,
                    session_id=session_id,
                    service_url=service_url,
                    wait_timeout=attempt_timeout,
                )
            except SessionRouteError as exc:
                failure = exc
            except KeyError as exc:
                # _socket_auth_token 拿不到本地 socket session：浏览器已经断开。
                failure = SessionRouteError(
                    REASON_SOCKET_CLOSED,
                    "browser socket closed before session route setup",
                )
                failure.__cause__ = exc
            else:
                try:
                    # 等锁也算进预算：另一个调用方正握着这把锁跑它自己的尝试时，
                    # 这里不能无期限地排队等下去。
                    async with asyncio.timeout(max(0.001, _remaining_seconds(deadline))):
                        async with route.lock:
                            if ensure_subscribed:
                                await self._ensure_subscribed_locked(
                                    route, timeout=_remaining_timeout(deadline)
                                )
                            result = await route.client.call(
                                event, payload, timeout=_remaining_timeout(deadline)
                            )
                            if mark_subscribed:
                                route.subscribed = True
                            return result
                except asyncio.CancelledError:
                    raise
                except (TimeoutError, asyncio.TimeoutError):
                    failure = SessionRouteError(
                        REASON_OWNER_TIMEOUT,
                        "session route call exceeded the caller deadline",
                    )
                except SessionRouteError as exc:
                    failure = exc
                except Exception as exc:
                    failure = _call_failure(exc)
                    if failure is None:
                        raise
            assert failure is not None
            if (
                attempt == 0
                and _retryable_route_failure(failure)
                and _retry_budget_allows(deadline)
            ):
                log.info(
                    "socket session route retrying after %s: sid=%s session=%s event=%s target=%s",
                    failure.reason,
                    sid,
                    session_id,
                    event,
                    service_url,
                )
                # 只摘掉自己这一代。并发调用可能已经换上新一代路由，整段 unsubscribe
                # 会把别人的重连任务 pop 掉并 cancel，第一个调用方就会吃到 CancelledError。
                await self._drop_failed_route(
                    sid=sid, session_id=session_id, route=route
                )
                # owner 说了多久之后再来就等多久（目前只有 auth_busy），否则立即
                # 重试会落在同一个容量窗口里再次被拒。等待也算在调用方预算里。
                if failure.retry_after:
                    wait = min(failure.retry_after, max(0.0, deadline - time.monotonic()))
                    if wait > 0:
                        await asyncio.sleep(wait)
                attempt += 1
                continue
            raise failure

    async def _drop_failed_route(
        self, *, sid: str, session_id: str, route: _RouteClient | None
    ) -> None:
        """摘掉刚失败的那一代路由，不碰并发调用已经换上的新一代。

        ``route is None`` 表示失败发生在建连阶段：那一代连接尝试由 ``_ensure_route``
        按 task 身份自行注销，这里没有已发布的路由可摘。
        """
        if route is None:
            return
        key = (sid, session_id)
        if self._routes.get(key) is not route:
            # 已经被更新的那一代替换掉了，清理归替换它的人负责。
            return
        self._routes.pop(key, None)
        await _disconnect_route(route)

    async def _ensure_subscribed(self, route: _RouteClient) -> None:
        async with route.lock:
            await self._ensure_subscribed_locked(route)

    async def _ensure_subscribed_locked(
        self, route: _RouteClient, *, timeout: int = _CALL_TIMEOUT_SECONDS
    ) -> None:
        if route.subscribed:
            return
        await route.client.call(
            "session:subscribe",
            {"session_id": route.session_id, "event_format": "raw"},
            timeout=timeout,
        )
        route.subscribed = True

    async def _ensure_route(
        self,
        *,
        sio: socketio.AsyncServer,
        sid: str,
        session_id: str,
        service_url: str,
        wait_timeout: int = _CONNECT_WAIT_TIMEOUT_SECONDS,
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
                sio=sio,
                sid=sid,
                session_id=session_id,
                service_url=service_url,
                wait_timeout=wait_timeout,
            )
        route = self._routes.get(key)
        if route is not None and route.client.connected and route.service_url == service_url:
            return route
        pending = asyncio.create_task(self._connect_route(
            sio=sio, sid=sid, session_id=session_id, service_url=service_url,
            previous=self._routes.get(key), wait_timeout=wait_timeout,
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
        try:
            return await asyncio.shield(pending)
        except BaseException:
            # 只注销自己这一代尝试：调用方被取消时共享的 task 还在跑，留着注册让后来者
            # 复用它；并发调用已经发布新一代时更不能把别人的 task 摘掉。
            if pending.done() and self._connecting.get(key) is pending:
                self._connecting.pop(key, None)
            raise

    async def _connect_route(
        self, *, sio: socketio.AsyncServer, sid: str, session_id: str,
        service_url: str, previous: _RouteClient | None,
        wait_timeout: int = _CONNECT_WAIT_TIMEOUT_SECONDS,
    ) -> _RouteClient:
        if previous is not None:
            await _disconnect_route(previous)

        token = await _socket_auth_token(sio, sid)
        if token is None:
            raise SessionRouteError(
                REASON_MISSING_AUTH_TOKEN,
                "missing socket auth token for session route proxy",
            )

        client = socketio.AsyncClient(reconnection=False)
        route = _RouteClient(sid=sid, session_id=session_id, service_url=service_url, client=client)
        # python-socketio 的 connect() 在抛 ConnectionError 前会先 disconnect()，
        # 那会清空 failed_namespaces；事后读这个字段永远是空，namespace/鉴权被拒
        # 会被一律归成 owner_unreachable，于是本来不该重试的失败被重试，用户拿到
        # 的是"请稍后重试"而不是"无法打开，请联系管理员"。所以在连接期间就用
        # connect_error 回调把拒绝记下来。
        #
        # 拒绝的 payload 也要留着：owner 用 429 + code=auth_busy 表示"刚重启，
        # 稍后重试"，那是暂时状态，不是永久拒绝——一律当成永久拒绝会让用户被
        # 告知"请联系管理员"，而实际上等一秒就好。
        rejected_payload: dict[str, Any] | None = None

        def note_namespace_rejection(*args: Any) -> None:
            nonlocal rejected_payload
            data = args[0] if len(args) == 1 else (args or None)
            rejected_payload = data if isinstance(data, dict) else {}

        # 不需要注销：client 随失败的 route 一起废弃，不会再触发任何回调。
        client.on("connect_error", note_namespace_rejection)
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
                wait_timeout=wait_timeout,
            )
            if not sio.manager.is_connected(sid, "/"):
                raise SessionRouteError(
                    REASON_SOCKET_CLOSED,
                    "browser disconnected during session route connection",
                )
        except BaseException as exc:
            # Engine.IO may already be connected before the Socket.IO namespace is.
            await _disconnect_route(route)
            failure = _connect_failure(exc, rejected_payload=rejected_payload)
            if failure is None:
                raise
            raise failure from exc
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
                    # The upstream AsyncClient runs this handler in a background
                    # task. Report failed delivery without leaking its timeout or
                    # acknowledging a frame the browser has never confirmed.
                    return {"delivered": False}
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


def _connect_failure(
    exc: BaseException, *, rejected_payload: dict[str, Any] | None
) -> SessionRouteError | None:
    """把 ``client.connect`` 的失败翻译成带 reason 的路由失败。

    ``rejected_payload`` 非 None 说明 owner 明确回了拒绝（由 ``connect_error``
    在连接期间捕获，而不是事后读被清空的客户端字段）；否则是连接一直没建起来
    （端口没人听、握手等到超时），两者的处置方式不同。

    拒绝里还分两类：``code=auth_busy``（429）表示 owner 刚重启、稍后就好，属于
    暂时状态，不能当成永久拒绝告诉用户"请联系管理员"。
    """
    if not isinstance(exc, SocketIOConnectionError):
        return None
    retry_after: float | None = None
    if rejected_payload is None:
        reason = REASON_OWNER_UNREACHABLE
    elif rejected_payload.get("code") == _AUTH_BUSY_CODE:
        reason = REASON_OWNER_BUSY
        raw = rejected_payload.get("retry_after")
        if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw >= 0:
            retry_after = float(raw)
    else:
        reason = REASON_OWNER_REJECTED
    return SessionRouteError(
        reason,
        f"session route upstream connect failed: {exc}",
        retry_after=retry_after,
    )


def _call_failure(exc: BaseException) -> SessionRouteError | None:
    """把 ``client.call`` 的失败翻译成带 reason 的路由失败；认不出的返回 None。"""
    if isinstance(exc, SocketIOTimeoutError):
        failure = SessionRouteError(
            REASON_OWNER_TIMEOUT,
            "session owner did not ack the routed call in time",
        )
    elif isinstance(exc, BadNamespaceError):
        failure = SessionRouteError(
            REASON_ROUTE_BROKEN,
            f"route upstream namespace is gone: {exc}",
        )
    elif isinstance(exc, SocketIOConnectionError):
        failure = SessionRouteError(
            REASON_ROUTE_BROKEN,
            f"route upstream connection is gone: {exc}",
        )
    else:
        return None
    failure.__cause__ = exc
    return failure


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
