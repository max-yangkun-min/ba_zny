"""Starlette middleware that authenticates requests via ``Authorization: Bearer sk-blade-...``.

工作流程：

1. 仅对 ``/api/`` 前缀的请求生效；其他请求直接放行。
2. 若 ``Authorization`` 头不是 ``Bearer sk-blade-`` 前缀，放行让 cookie 鉴权处理。
3. 只接受中心验证的 v3 PAT；历史用户 key 拒绝。
4. 命中 key：把对应 :class:`User` 与 record 注入 ``request.state``；
   :func:`auth_setup.authenticate_request` 看到 ``request.state.api_key_user`` 后直接返回，
   绕过 SDK 的 cookie/JWT 解析。
5. 未命中或已撤销：直接返回 401，不调 ``call_next``。
6. 请求结束后把 ``(key_id, now)`` 推入进程内 buffer，由后台协程批量写入数据库。
"""

from __future__ import annotations

import asyncio
import logging
import threading
from datetime import datetime, timedelta, timezone
from time import monotonic

from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import JSONResponse, Response

from .api_keys import KEY_PREFIX, KEY_V3_PREFIX, LAST_USED_WINDOW, ApiKeyRecord, ApiKeyStore
from .auth import UserDB, claims_to_dict
from blade_auth_client.errors import InvalidTokenError
from fastapi import HTTPException

from .auth_setup import extract_bearer_credential, verify_and_provision

logger = logging.getLogger(__name__)

_API_PREFIX = "/api/"

SDK_PAT_COOKIE_NAME = "blade_sdk_pat"
"""沙盒内置浏览器的登录态 cookie，值是一条 v3 PAT。

沙盒 Chrome 拿不到 Casdoor 的 JWT cookie，而浏览器**导航**又带不了
``Authorization`` 头，于是授权页一导航过去就是 401。放 localStorage 里同样解决
不了导航，历史上为此绕出过一条 fetch + ``document.write`` 的假导航链路。

改用 cookie 之后导航天然带鉴权。cookie 用的还是那条不会过期的 PAT，所以不需要
任何续期逻辑——JWT 会过期而沙盒里没人能重走 OAuth，这是它不能装 JWT 的原因。
"""

SDK_PAT_COOKIE_PATH = "/api/auth/sdk/"
"""这个 cookie 只在授权页自己的路径下生效。

cookie 按域名共享、**不区分端口**，所以沙盒里智能体开发的应用页（另一个端口）
发往 Server 的请求也会自动带上它。限定 Path 之后，只有授权页导航带得到，业务
页调 ``/api/sessions`` 之类一律带不上，授权这道关才不会形同虚设。
"""

_AUTH_WHITELIST: tuple[str, ...] = (
    "/api/auth/login",
    "/api/auth/logout",
    "/api/auth/callback",
    "/api/auth/oauth",
    "/api/auth/casdoor",
    "/api/healthz",
    "/api/health",
    "/api/version",
    "/api/frontend_config",
    "/api/app-runtime/v1/events",
    "/api/daemon/transfers",
)
"""这些路径上跳过 API key 解析，由各自原有的鉴权 / 公开策略处理。"""


class LastUsedBuffer:
    """Keep one usage sample per key per window, including after a drain."""

    def __init__(self, *, window: timedelta = LAST_USED_WINDOW) -> None:
        self._lock = threading.Lock()
        self._window_seconds = window.total_seconds()
        self._pending: dict[str, datetime] = {}
        self._recent: dict[str, tuple[float, datetime, datetime | None]] = {}

    def push(self, key_id: str, when: datetime, *, created_at: datetime | None = None) -> None:
        with self._lock:
            now = monotonic()
            recent = self._recent.get(key_id)
            # Managed PAT rotation can reuse an ID and reset its usage time.
            if recent is not None and recent[2] == created_at and now < recent[0]:
                return
            self._recent[key_id] = (now + self._window_seconds, when, created_at)
            self._pending[key_id] = when

    def drain(self) -> dict[str, datetime]:
        with self._lock:
            now = monotonic()
            self._recent = {key_id: entry for key_id, entry in self._recent.items() if now < entry[0]}
            snapshot = self._pending
            self._pending = {}
        return snapshot

    def release_failed(self, updates: dict[str, datetime]) -> None:
        with self._lock:
            for key_id, when in updates.items():
                recent = self._recent.get(key_id)
                if recent is not None and recent[1] is when:
                    del self._recent[key_id]

    def is_empty(self) -> bool:
        with self._lock:
            return not self._pending


def _is_whitelisted(path: str) -> bool:
    for prefix in _AUTH_WHITELIST:
        if path == prefix or path.startswith(prefix + "/"):
            return True
    return False


def _extract_sdk_pat_cookie(request: Request) -> str | None:
    """取沙盒注入的 PAT cookie；不在授权页路径上、或不是 v3 PAT 一律当没有。"""
    if not request.url.path.startswith(SDK_PAT_COOKIE_PATH):
        return None
    token = request.cookies.get(SDK_PAT_COOKIE_NAME, "").strip()
    return token if token.startswith(KEY_V3_PREFIX) else None


class RevokedApiKey(InvalidTokenError):
    pass


async def _verify_api_key(token: str, store: ApiKeyStore):
    record = await asyncio.to_thread(store.get_record_by_plaintext, token)
    if record is not None and not record.is_active:
        raise RevokedApiKey("API key revoked")
    user, claims = await verify_and_provision(token)
    if record is None:
        # Provisioning can register a PAT that was not in the first lookup.
        record = await asyncio.to_thread(store.get_record_by_plaintext, token)
        if record is not None and not record.is_active:
            raise RevokedApiKey("API key revoked")
    return user, claims, record


async def resolve_api_key_user(
    token: str | None, *, store: ApiKeyStore, user_db: UserDB
) -> tuple[object, ApiKeyRecord | None] | None:
    """Resolve current v3 PATs for HTTP and dedicated browser channels."""
    if not token or not token.startswith(KEY_V3_PREFIX):
        return None
    try:
        user, _claims, record = await _verify_api_key(token, store)
    except InvalidTokenError:
        return None
    return user, record


class ApiKeyAuthMiddleware(BaseHTTPMiddleware):
    """识别 Bearer sk-blade-... 并把 user 注入 request.state。"""

    def __init__(
        self,
        app,
        *,
        store: ApiKeyStore,
        user_db: UserDB,
        buffer: LastUsedBuffer,
    ) -> None:
        super().__init__(app)
        self._store = store
        self._user_db = user_db
        self._buffer = buffer

    async def dispatch(
        self, request: Request, call_next: RequestResponseEndpoint
    ) -> Response:
        path = request.url.path
        if not path.startswith(_API_PREFIX) or _is_whitelisted(path):
            return await call_next(request)

        header = request.headers.get("authorization")
        token = extract_bearer_credential(header)
        source = "bearer"
        if token == "":
            return JSONResponse(status_code=401, content={"detail": "invalid token"})
        if token is None:
            # 沙盒内置浏览器导航到授权页时带不了 Authorization 头，回退到 cookie。
            token = _extract_sdk_pat_cookie(request)
            source = "cookie"
        if token is None or not token.startswith(KEY_PREFIX):
            return await call_next(request)

        if token.startswith(KEY_V3_PREFIX):
            try:
                user, claims, record = await _verify_api_key(token, self._store)
            except RevokedApiKey:
                return JSONResponse(status_code=401, content={"detail": "api key revoked"})
            except HTTPException as exc:
                return JSONResponse(
                    status_code=exc.status_code,
                    content={"detail": exc.detail}, headers=exc.headers,
                )
            except InvalidTokenError:
                return JSONResponse(status_code=401, content={"detail": "invalid token"})
            request.state.api_key_user = user
            request.state.api_key_token = token
            request.state.api_key_claims = claims_to_dict(claims)
            request.state.blade_auth_token = token
            request.state.blade_auth_source = source
            request.state.credential_purpose = ""
            if record is not None:
                request.state.api_key_record = record
            return await self._call_authenticated(request, call_next, user, record)

        return JSONResponse(status_code=401, content={"detail": "invalid api key"})

    async def _call_authenticated(self, request, call_next, user, record) -> Response:
        from .http_admission import (
            defer_api_key_user_to_handler,
            overload_response,
            reserve_http_user,
        )

        if not defer_api_key_user_to_handler(request) and not reserve_http_user(request, user.id):
            return overload_response()
        response = await call_next(request)
        if record is not None:
            self._buffer.push(record.id, datetime.now(timezone.utc), created_at=record.created_at)
        return response


def flush_buffer_once(store: ApiKeyStore, buffer: LastUsedBuffer) -> int:
    """Flush queued samples and return the number submitted to the store."""
    pending = buffer.drain()
    if pending:
        try:
            store.touch_last_used(pending)
        except Exception:
            buffer.release_failed(pending)
            raise
    return len(pending)


async def run_flush_loop(
    store: ApiKeyStore,
    buffer: LastUsedBuffer,
    *,
    stop: asyncio.Event,
    interval_seconds: float = 30.0,
) -> None:
    """Flush periodically and drain once more after shutdown is requested."""
    while True:
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval_seconds)
        except TimeoutError:
            pass
        stopped = stop.is_set()
        try:
            await asyncio.to_thread(flush_buffer_once, store, buffer)
        except Exception:
            logger.exception("api key last_used flush failed")
        if stopped:
            return
