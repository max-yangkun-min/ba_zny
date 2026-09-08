"""Starlette middleware that authenticates requests via ``Authorization: Bearer sk-blade-...``.

工作流程：

1. 仅对 ``/api/`` 前缀的请求生效；其他请求直接放行。
2. 若 ``Authorization`` 头不是 ``Bearer sk-blade-`` 前缀，放行让 cookie 鉴权处理。
3. ``sk-blade-v2-*`` 走统一 auth layer；legacy ``sk-blade-*`` 走本地表。
4. 命中 key：把对应 :class:`User` 与 record 注入 ``request.state``；
   :func:`auth_setup.authenticate_request` 看到 ``request.state.api_key_user`` 后直接返回，
   绕过 SDK 的 cookie/JWT 解析。
5. 未命中或已撤销：直接返回 401，不调 ``call_next``。
6. 请求结束后把 ``(key_id, now)`` 推入进程内 buffer，由后台协程批量 flush 到 SQLite。
"""

from __future__ import annotations

import logging
import threading
from datetime import datetime, timezone
from typing import Iterable

from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import JSONResponse, Response

from .api_keys import KEY_PREFIX, KEY_V3_PREFIX, ApiKeyRecord, ApiKeyStore
from .auth import UserDB, claims_to_dict
from .auth_setup import AuthRefreshBusy, verify_and_provision_cached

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
    # Published applications report anonymous page views without the author's
    # session credentials; the collector validates the public app identity.
    "/api/app-runtime/v1/events",
    # 大文件中转：daemon 另开一条 HTTP 连接搬数据，它手上只有控制连接下发的一次性
    # 票据，没有用户的 API key。票据与单次传输绑定、不可猜、会过期，是这条通道的
    # 全部凭据——端点自己校验，不走这层。
    "/api/daemon/transfers",
)
"""这些路径上跳过 API key 解析，由各自原有的鉴权 / 公开策略处理。"""


class LastUsedBuffer:
    """进程内 ``{key_id: latest_ts}`` 合并队列；线程安全。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pending: dict[str, datetime] = {}

    def push(self, key_id: str, when: datetime) -> None:
        with self._lock:
            current = self._pending.get(key_id)
            if current is None or when > current:
                self._pending[key_id] = when

    def drain(self) -> dict[str, datetime]:
        with self._lock:
            snapshot = self._pending
            self._pending = {}
        return snapshot

    def is_empty(self) -> bool:
        with self._lock:
            return not self._pending


def _is_whitelisted(path: str) -> bool:
    for prefix in _AUTH_WHITELIST:
        if path == prefix or path.startswith(prefix + "/"):
            return True
    return False


def _extract_bearer(header_value: str | None) -> str | None:
    if not header_value:
        return None
    stripped = header_value.strip()
    if not stripped.lower().startswith("bearer "):
        return None
    token = stripped[7:].strip()
    return token or None


def _extract_sdk_pat_cookie(request: Request) -> str | None:
    """取沙盒注入的 PAT cookie；不在授权页路径上、或不是 v3 PAT 一律当没有。"""
    if not request.url.path.startswith(SDK_PAT_COOKIE_PATH):
        return None
    token = request.cookies.get(SDK_PAT_COOKIE_NAME, "").strip()
    return token if token.startswith(KEY_V3_PREFIX) else None


def _is_revoked_attempt(store: ApiKeyStore, plaintext: str) -> bool:
    """该 plaintext 是否对应一条已吊销的本地 key（用于区分 401 文案 revoked/invalid）。"""
    return store.is_revoked_plaintext(plaintext)


async def resolve_api_key_user(
    token: str | None, *, store: ApiKeyStore, user_db: UserDB
) -> tuple[object, "ApiKeyRecord"] | None:
    """校验 ``sk-blade-*`` plaintext，返回 ``(user, record)``；无效/已撤销/不一致返回 None。

    与 middleware 的 HTTP 路径语义一致（v2 走统一 auth layer verify/provision
    + 用户一致性校验，legacy 查本地 users 表），供 WebSocket 等非 HTTP 入口复用。
    """
    if not token or not token.startswith(KEY_PREFIX):
        return None
    if token.startswith(KEY_V3_PREFIX):
        # v3 PAT：blade-oauth 中心化校验 + 即时 provision。验签后再查吊销表：
        # 本地自助 key（落库）被吊销则拒；blade-oauth 身份 PAT 不在库 → 放行。
        try:
            user, _claims = await verify_and_provision_cached(token)
        except AuthRefreshBusy:
            raise
        except Exception:
            logger.info("v3 pat auth failed", exc_info=True)
            return None
        record = store.lookup_by_plaintext(token)  # 活跃本地 key；外部 PAT 或已吊销 → None
        if record is None and _is_revoked_attempt(store, token):
            return None  # 本地 key 已吊销
        return user, record  # type: ignore[return-value]
    record = store.lookup_by_plaintext(token)
    if record is None:
        return None
    user = user_db.get_by_id(record.user_id)
    if user is None:
        logger.warning("api key %s references missing user %s", record.id, record.user_id)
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
        token = _extract_bearer(header)
        if token is None:
            # 沙盒内置浏览器导航到授权页时带不了 Authorization 头，回退到 cookie。
            token = _extract_sdk_pat_cookie(request)
        if token is None or not token.startswith(KEY_PREFIX):
            return await call_next(request)

        # v3 PAT：blade-oauth 中心化校验 + 即时 provision。验签后再查吊销表：
        # blade-oauth 身份 PAT 不在本地表 → 纯无状态放行；
        # 用户自助创建的本地 key 落表，被吊销则拒、活跃则同时记 last_used。
        if token.startswith(KEY_V3_PREFIX):
            try:
                user, claims = await verify_and_provision_cached(token)
            except AuthRefreshBusy as exc:
                return JSONResponse(
                    status_code=exc.status_code,
                    content={"detail": exc.detail}, headers=exc.headers,
                )
            except Exception:
                logger.info("v3 pat auth failed", exc_info=True)
                return JSONResponse(status_code=401, content={"detail": "invalid token"})
            record = self._store.lookup_by_plaintext(token)
            if record is None and _is_revoked_attempt(self._store, token):
                return JSONResponse(status_code=401, content={"detail": "api key revoked"})
            request.state.api_key_user = user
            request.state.api_key_token = token
            # v3 PAT 是 BO 验签过的完整身份，admin claims 必须原样带下去——
            # 裁成 {sub,email} 的话，BO 管理员用 PAT 访问会被判成普通用户。
            request.state.api_key_claims = claims_to_dict(claims)
            if record is not None:
                request.state.api_key_record = record
            return await self._call_authenticated(request, call_next, user, record)

        record = self._store.lookup_by_plaintext(token)
        if record is None:
            if _is_revoked_attempt(self._store, token):
                return JSONResponse(
                    status_code=401,
                    content={"detail": "api key revoked"},
                )
            return JSONResponse(
                status_code=401,
                content={"detail": "invalid api key"},
            )

        user = self._user_db.get_by_id(record.user_id)
        if user is None:
            # key 存在但用户被删；当作无效 key 处理，不暴露内部状态
            logger.warning("api key %s references missing user %s", record.id, record.user_id)
            return JSONResponse(
                status_code=401,
                content={"detail": "invalid api key"},
            )

        request.state.api_key_record = record
        request.state.api_key_user = user

        return await self._call_authenticated(request, call_next, user, record)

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
            self._buffer.push(record.id, datetime.now(timezone.utc))
        return response


def flush_buffer_once(store: ApiKeyStore, buffer: LastUsedBuffer) -> int:
    """把 buffer 中累积的更新一次性写入；返回写入条数。"""
    pending = buffer.drain()
    if pending:
        store.touch_last_used(pending)
    return len(pending)


async def run_flush_loop(
    store: ApiKeyStore,
    buffer: LastUsedBuffer,
    *,
    interval_seconds: float = 5.0,
    iterations: Iterable[int] | None = None,
) -> None:
    """后台协程：每 ``interval_seconds`` 秒 flush 一次。

    ``iterations`` 仅供测试注入有限循环；生产环境传 None 进入无限循环。
    """
    import asyncio

    counter = iter(iterations) if iterations is not None else None
    while True:
        await asyncio.sleep(interval_seconds)
        try:
            flush_buffer_once(store, buffer)
        except Exception:
            logger.exception("api key last_used flush failed")
        if counter is not None:
            try:
                next(counter)
            except StopIteration:
                return
