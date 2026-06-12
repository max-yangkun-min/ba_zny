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

from .api_keys import KEY_PREFIX, KEY_V2_PREFIX, ApiKeyRecord, ApiKeyStore
from .auth import UserDB

logger = logging.getLogger(__name__)

_API_PREFIX = "/api/"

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


def _is_revoked_attempt(store: ApiKeyStore, plaintext: str) -> bool:
    """判断 401 应展示 ``revoked`` 还是 ``invalid``。

    ``lookup_by_plaintext`` 已经过滤掉已撤销记录；要区分文案需再查一次全表。
    用直连 SQL 而不是新增 store 方法，避免污染 store 的对外语义。
    """
    from hashlib import sha256

    key_hash = sha256(plaintext.encode("utf-8")).hexdigest()
    with store._connection() as conn:  # noqa: SLF001 — 同包内部访问
        row = conn.execute(
            "SELECT 1 FROM user_api_keys WHERE key_hash = ? AND revoked_at IS NOT NULL",
            (key_hash,),
        ).fetchone()
    return row is not None


async def resolve_api_key_user(
    token: str | None, *, store: ApiKeyStore, user_db: UserDB
) -> tuple[object, "ApiKeyRecord"] | None:
    """校验 ``sk-blade-*`` plaintext，返回 ``(user, record)``；无效/已撤销/不一致返回 None。

    与 middleware 的 HTTP 路径语义一致（v2 走统一 auth layer verify/provision
    + 用户一致性校验，legacy 查本地 users 表），供 WebSocket 等非 HTTP 入口复用。
    """
    if not token or not token.startswith(KEY_PREFIX):
        return None
    record = store.lookup_by_plaintext(token)
    if record is None:
        return None
    if token.startswith(KEY_V2_PREFIX):
        from .auth_setup import get_auth

        try:
            claims = await get_auth().verify(token)
            user = await get_auth().provision(claims)
        except Exception:
            logger.info("v2 api key auth failed", exc_info=True)
            return None
        if getattr(user, "id", None) != record.user_id:
            logger.warning("v2 api key user mismatch for key %s", record.id)
            return None
        return user, record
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
        if token is None or not token.startswith(KEY_PREFIX):
            return await call_next(request)

        if token.startswith(KEY_V2_PREFIX):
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
            try:
                from .auth_setup import get_auth

                claims = await get_auth().verify(token)
                user = await get_auth().provision(claims)
            except Exception:
                logger.info("v2 api key auth failed", exc_info=True)
                return JSONResponse(
                    status_code=401,
                    content={"detail": "invalid api key"},
                )
            if getattr(user, "id", None) != record.user_id:
                logger.warning("v2 api key user mismatch for key %s", record.id)
                return JSONResponse(
                    status_code=401,
                    content={"detail": "invalid api key"},
                )
            request.state.api_key_user = user
            request.state.api_key_token = token
            request.state.api_key_claims = {"sub": claims.sub, "email": claims.email}
            request.state.api_key_record = record
            response = await call_next(request)
            self._buffer.push(record.id, datetime.now(timezone.utc))
            return response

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

        response = await call_next(request)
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
