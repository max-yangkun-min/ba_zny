"""Session-owner business routing over authenticated HTTP, using the browser sid."""

from __future__ import annotations

import asyncio
from dataclasses import asdict
import uuid
from dataclasses import dataclass, field
from typing import Any

import httpx

from .socketio_bridge import BusinessSocket, decode, encode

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


@dataclass
class _Route:
    sio: BusinessSocket
    sid: str
    session_id: str
    service_url: str
    subscribed: bool = False
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


class SocketSessionRouteProxy:
    def __init__(self) -> None:
        self._routes: dict[tuple[str, str], _Route] = {}

    async def disconnect(self, sid: str) -> None:
        routes = [r for key, r in list(self._routes.items()) if key[0] == sid]
        for route in routes:
            self._routes.pop((sid, route.session_id), None)
        # Each owner holds one context for this browser, even with many sessions.
        for url in {r.service_url for r in routes}:
            route = next(r for r in routes if r.service_url == url)
            try:
                await route.sio.request(
                    url,
                    "call",
                    {"sid": sid, "event": "disconnect", "args": encode([])},
                    timeout=5,
                )
            except httpx.HTTPError:
                pass  # The shared connection lease also releases owner observers.

    async def unsubscribe(self, *, sid: str, session_id: str) -> None:
        route = self._routes.pop((sid, session_id), None)
        if route:
            try:
                await self._invoke(
                    route, "session:unsubscribe", {"session_id": session_id}, 5
                )
            except httpx.HTTPError:
                pass

    async def subscribe(self, *, sio, sid, payload, session_id, service_url) -> Any:
        return await self._call(
            sio=sio,
            sid=sid,
            payload=payload,
            session_id=session_id,
            service_url=service_url,
            event="session:subscribe",
            ensure_subscribed=False,
            mark_subscribed=True,
            deadline_seconds=5,
        )

    async def chat_send(self, *, sio, sid, payload, session_id, service_url) -> Any:
        return await self._call(
            sio=sio,
            sid=sid,
            payload=payload,
            session_id=session_id,
            service_url=service_url,
            event="chat:send",
            ensure_subscribed=True,
        )

    async def chat_stop(self, *, sio, sid, payload, session_id, service_url) -> Any:
        return await self._call(
            sio=sio,
            sid=sid,
            payload=payload,
            session_id=session_id,
            service_url=service_url,
            event="chat:stop",
            ensure_subscribed=False,
        )

    async def queue_command(
        self, *, sio, sid, event, payload, session_id, service_url
    ) -> Any:
        return await self._call(
            sio=sio,
            sid=sid,
            payload=payload,
            session_id=session_id,
            service_url=service_url,
            event=event,
            ensure_subscribed=True,
            deadline_seconds=10,
        )

    async def _invoke(self, route: _Route, event: str, payload: Any, budget: float):
        request_id = uuid.uuid4().hex
        await route.sio.request(
            route.service_url,
            "begin",
            {
                "sid": route.sid,
                "event": event,
                "args": encode([payload]),
                "request_id": request_id,
                "budget": budget,
            },
            timeout=budget,
        )
        response = await route.sio.request(
            route.service_url, "result", {"request_id": request_id}, timeout=budget
        )
        args = decode(response)
        return args[0] if len(args) == 1 else (tuple(args) if args else None)

    async def _call(
        self,
        *,
        sio,
        sid,
        session_id,
        service_url,
        event,
        payload,
        ensure_subscribed,
        mark_subscribed=False,
        deadline_seconds=30,
    ) -> Any:
        key = (sid, session_id)
        route = self._routes.setdefault(key, _Route(sio, sid, session_id, service_url))
        try:
            async with asyncio.timeout(deadline_seconds):
                async with route.lock:
                    session = dict(await sio.get_session(sid))
                    if session.get("access_host") is not None:
                        session["access_host"] = asdict(session["access_host"])
                    await sio.request(
                        service_url,
                        "attach",
                        {"sid": sid, "session": session},
                        timeout=min(5, deadline_seconds),
                    )
                    if ensure_subscribed and not route.subscribed:
                        result = await self._invoke(
                            route,
                            "session:subscribe",
                            {"session_id": session_id, "event_format": "raw"},
                            deadline_seconds,
                        )
                        if isinstance(result, dict) and result.get("ok") is False:
                            return result
                        route.subscribed = True
                # Stop must not wait for a long send result while holding this lock.
                result = await self._invoke(route, event, payload, deadline_seconds)
                if mark_subscribed and (
                    not isinstance(result, dict) or result.get("ok") is not False
                ):
                    route.subscribed = True
                return result
        except TimeoutError as exc:
            raise SessionRouteError(
                REASON_OWNER_TIMEOUT, "owner operation result unknown"
            ) from exc
        except httpx.HTTPError as exc:
            # Once an HTTP request was sent, execution may have started. Never replay.
            raise SessionRouteError(
                REASON_OWNER_UNREACHABLE, "owner temporarily unavailable"
            ) from exc
