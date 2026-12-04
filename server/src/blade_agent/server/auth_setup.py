"""blade-auth-client 0.4 装配：构造 `BladeAuth` + 实现 `LazyProvisioner`。

对外三个入口：

- ``init_auth(user_db)`` —— app 启动时调一次，eager 构造 BladeAuth 单例
- ``get_auth()`` —— 业务层拿 BladeAuth（router / require / current / socketio）
- ``authenticate_request(request, *, allow_query_token)`` —— 统一的请求级身份解析，
  组装 ``AuthenticatedUser``；仅给 ``deps.py`` 的 query-token 分支用。
"""

from __future__ import annotations

import logging
import os
import threading
import asyncio
import math
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable
from urllib.parse import parse_qs

import httpx

from blade_auth_client import AuthConfig, BladeAuth, CasdoorClaims, LazyProvisioner
from blade_auth_client.errors import InvalidTokenError, JwksUnavailableError
from blade_auth_client.cookie.policy import clear_session_cookie, read_session_token
from starlette.responses import Response
from blade_agent.host.service_endpoints import (
    ServiceNotConfigured,
    optional_service_url,
    service_url,
)
from fastapi import HTTPException, Request, status
from sqlalchemy.exc import TimeoutError as PoolTimeout
from starlette.requests import HTTPConnection

from .api_keys import (
    KEY_PREFIX,
    KEY_V3_PREFIX,
    ApiKeyAlreadyExists,
    ApiKeyQuotaExceeded,
    ApiKeyStore,
)
from .auth import (
    UserProvisionBusy,
    AuthenticatedUser,
    User,
    UserDB,
    claims_to_dict,
)
from .deps_license import enforce_license
from .http_admission import require_http_user_capacity

logger = logging.getLogger(__name__)

_OAUTH_CONFIG_YAML_DEFAULT = "configs/oauth_config.yaml"
_MOCK_AUTO_API_KEY_NAME = "系统自动创建（Mock 模式）"
_OAUTH_HTTP_TIMEOUT = httpx.Timeout(60.0)
_OAUTH_HTTP_LIMITS = httpx.Limits(
    max_connections=20,
    max_keepalive_connections=20,
    keepalive_expiry=30.0,
)

_auth: BladeAuth[User] | None = None
_auth_http_client: httpx.AsyncClient | None = None


class AuthRefreshBusy(HTTPException):
    retry_after_seconds = 1
    websocket_close_code = status.WS_1013_TRY_AGAIN_LATER

    def __init__(self) -> None:
        super().__init__(
            429, "authentication refresh is busy; retry later",
            headers={"Retry-After": str(self.retry_after_seconds)},
        )

class _VerifyProvisionWork:
    def __init__(
        self, task: asyncio.Task[tuple[User, CasdoorClaims]],
    ) -> None:
        self.task = task
        self.waiters = 0


_VERIFY_PROVISION_REFRESH_CAPACITY = 40
_verify_provision_inflight: dict[str, _VerifyProvisionWork] = {}
_verify_provision_lock = threading.Lock()

_PROVISION_CACHE_TTL_SECONDS = 300.0
_PROVISION_CACHE_MAX_ENTRIES = 4096
_POSTGRES_PROVISION_BUDGET_SECONDS = 3.0


def _provision_concurrency() -> int:
    """Concurrent first-request authentications allowed per worker process.

    Every cold page load misses ProvisionCache and lands here, so the ceiling
    decides how many new users can be admitted at once instead of queueing
    until the request budget above expires. Admission that times out surfaces
    as 503 "user database is busy", which reads like a database problem but is
    really queue depth: the pool has never been the limit (a busy pool reports
    "user database connection pool is busy" and never appeared in that run).

    Set high enough that a full cold start of the expected user count fits.
    Lower it with BLADE_AGENT_PROVISION_CONCURRENCY when the database is shared.
    """
    raw = os.environ.get("BLADE_AGENT_PROVISION_CONCURRENCY", "").strip()
    if raw.isdigit() and int(raw) > 0:
        return int(raw)
    return 1024


_PROVISION_CONCURRENCY = _provision_concurrency()

ProvisionFingerprint = tuple[str, str, str | None, str | None]


def _provision_username(claims: CasdoorClaims) -> str:
    return (
        claims.preferred_username
        or claims.name
        or claims.email
        or claims.sub
    )


def _provision_fingerprint(claims: CasdoorClaims) -> ProvisionFingerprint | None:
    """The identity fields provisioning writes; everything else it only reads.

    Keeping the key in step with ``UserDB._provision_changes`` is what makes the
    cache safe: any claim the provisioner would have written back changes the
    key, so the stale entry is never the one that gets served.
    """
    if not claims.sub:
        return None
    return (claims.sub, _provision_username(claims), claims.picture, claims.name)


class ProvisionCache:
    """Memoize "verified claims -> local user" so steady traffic skips the database.

    This is **not** the packaged verify+provision cache #2486 removed. That one
    also froze credential validity for 60-120s, which pushed revocation past its
    5s budget. Here only the ``sub -> local user`` mapping is remembered — a
    binding ``uq_oauth_provider_sub`` keeps immutable. Validity, local revocation
    and license are all decided outside this cache and stay per-request.

    Keyed by verified claims rather than by the token, so nothing here holds a
    credential and one entry serves every token the same person presents.
    """

    def __init__(
        self,
        ttl_seconds: float = _PROVISION_CACHE_TTL_SECONDS,
        max_entries: int = _PROVISION_CACHE_MAX_ENTRIES,
        *,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._ttl = ttl_seconds
        self._max_entries = max_entries
        self._clock = clock
        self._entries: dict[ProvisionFingerprint, tuple[float, User]] = {}
        self._lock = threading.Lock()
        self.hits = 0
        self.misses = 0

    @property
    def enabled(self) -> bool:
        return self._ttl > 0 and self._max_entries > 0

    def get(self, key: ProvisionFingerprint | None) -> User | None:
        if key is None or not self.enabled:
            return None
        now = self._clock()
        with self._lock:
            entry = self._entries.get(key)
            if entry is None or now >= entry[0]:
                self.misses += 1
                return None
            self.hits += 1
            return entry[1]

    def put(self, key: ProvisionFingerprint | None, user: User) -> None:
        if key is None or not self.enabled:
            return
        with self._lock:
            self._entries[key] = (self._clock() + self._ttl, user)
            self._prune_locked()

    def _prune_locked(self) -> None:
        if len(self._entries) <= self._max_entries:
            return
        now = self._clock()
        for key in [k for k, (expires, _) in self._entries.items() if expires <= now]:
            del self._entries[key]
        if len(self._entries) <= self._max_entries:
            return
        oldest = sorted(self._entries.items(), key=lambda item: item[1][0])
        for key, _ in oldest[: len(self._entries) - self._max_entries]:
            del self._entries[key]

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()


class BladeAgentProvisioner(LazyProvisioner[User]):
    """按 CasdoorClaims 在本地 users / oauth_accounts 表做 idempotent upsert。

    SDK 每个受保护请求都会调一次 provisioner，实现必须轻量 + 幂等 —— 重活
    （欢迎邮件、审计日志）要放在 ``if binding is None:`` 分支里。
    """

    def __init__(self, user_db: UserDB, *, is_mock_mode: bool = False) -> None:
        self._user_db = user_db
        self._api_key_store = ApiKeyStore(user_db._db_path)
        self._is_mock_mode = is_mock_mode
        self._postgres = user_db._sessionmaker.kw["bind"].dialect.name == "postgresql"
        self._provision_lock = asyncio.Lock()
        # One slot per concurrent first-request auth. The old value of 4 assumed
        # steady traffic, where ProvisionCache absorbs almost everything; it
        # collapsed on a cold start because every user misses the cache at the
        # same moment. Sized against the connection pool below (each slot holds
        # at most one connection), not against CPU.
        workers = _PROVISION_CONCURRENCY if self._postgres else 1
        self._pg_slots = asyncio.Semaphore(workers)
        self._pg_work: dict[str, tuple[ProvisionFingerprint | None, asyncio.Task[User]]] = {}
        self._executor = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="auth-provision")
        self._closed = False
        self._cancelled: threading.Event | None = None
        self.cache = ProvisionCache()

    async def provision_user(self, claims: CasdoorClaims) -> User:
        if self._closed:
            raise HTTPException(503, "user database is busy", headers={"Retry-After": "1"})
        fingerprint = _provision_fingerprint(claims)
        cached = self.cache.get(fingerprint)
        if cached is not None:
            return cached
        if self._postgres:
            return await self._provision_postgres(claims, fingerprint)
        deadline = time.monotonic() + 0.5
        cancelled = threading.Event()
        acquired = False
        work = None
        try:
            async with asyncio.timeout(0.5):
                await self._provision_lock.acquire()
                acquired = True
                if self._closed:
                    raise HTTPException(503, "user database is busy", headers={"Retry-After": "1"})
                # The lock is held until the actual worker exits, so this pool
                # has at most one submitted job, including after cancellation.
                work = asyncio.get_running_loop().run_in_executor(
                    self._executor, self._provision_user_sync, claims, deadline, cancelled,
                )
                self._cancelled = cancelled
                work.add_done_callback(self._finish_provision)
                user = await asyncio.shield(work)
                self.cache.put(fingerprint, user)
                return user
        except (TimeoutError, UserProvisionBusy) as exc:
            cancelled.set()
            reason = (
                "database_busy" if isinstance(exc, UserProvisionBusy)
                else "execution_timeout" if acquired else "admission_timeout"
            )
            logger.warning("auth provision unavailable reason=%s", reason)
            raise HTTPException(503, "user database is busy", headers={"Retry-After": "1"}) from exc
        except BaseException:
            cancelled.set()
            raise
        finally:
            if acquired and work is None:
                self._provision_lock.release()

    def _finish_provision(self, work: asyncio.Future[User]) -> None:
        self._cancelled = None
        self._provision_lock.release()
        if not work.cancelled():
            work.exception()

    async def _provision_postgres(self, claims: CasdoorClaims, fingerprint: ProvisionFingerprint | None) -> User:
        deadline = asyncio.get_running_loop().time() + _POSTGRES_PROVISION_BUDGET_SECONDS
        try:
            async with asyncio.timeout_at(deadline):
                while not self._closed:
                    existing = self._pg_work.get(claims.sub)
                    if existing is None:
                        task = asyncio.create_task(self._run_postgres_provision(claims, fingerprint, deadline))
                        self._pg_work[claims.sub] = (fingerprint, task)
                        task.add_done_callback(lambda work: work.exception() if not work.cancelled() else None)
                        return await asyncio.shield(task)
                    active_fingerprint, task = existing
                    if active_fingerprint == fingerprint:
                        return await asyncio.shield(task)
                    try:
                        await asyncio.shield(task)
                    except HTTPException:
                        pass
        except TimeoutError as exc:
            logger.warning("auth provision unavailable reason=postgres_request_timeout")
            raise HTTPException(503, "user database is busy", headers={"Retry-After": "1"}) from exc
        raise HTTPException(503, "user database is busy", headers={"Retry-After": "1"})

    async def _run_postgres_provision(
        self, claims: CasdoorClaims, fingerprint: ProvisionFingerprint | None, deadline: float,
    ) -> User:
        loop = asyncio.get_running_loop()
        acquired = False
        try:
            async with asyncio.timeout_at(deadline):
                await self._pg_slots.acquire()
                acquired = True
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise TimeoutError
            if self._closed:
                raise HTTPException(503, "user database is busy", headers={"Retry-After": "1"})
            user = await loop.run_in_executor(
                self._executor, self._provision_user_sync, claims,
                time.monotonic() + remaining, None, remaining,
            )
            self.cache.put(fingerprint, user)
            return user
        except (TimeoutError, PoolTimeout, UserProvisionBusy) as exc:
            reason = (
                "postgres_database_busy" if isinstance(exc, (PoolTimeout, UserProvisionBusy))
                else "postgres_admission_timeout"
            )
            logger.warning("auth provision unavailable reason=%s", reason)
            raise HTTPException(503, "user database is busy", headers={"Retry-After": "1"}) from exc
        finally:
            if acquired:
                self._pg_slots.release()
            self._pg_work.pop(claims.sub, None)

    async def aclose(self) -> None:
        """Stop admission and drain the actual DB job before DB disposal."""
        self._closed = True
        if self._pg_work:
            await asyncio.gather(*(task for _, task in self._pg_work.values()), return_exceptions=True)
        if self._cancelled is not None:
            self._cancelled.set()
        # Acquiring the same lock also waits for a timed-out/cancelled caller's
        # shielded worker. No default-executor work or blocking join is needed.
        async with self._provision_lock:
            self._executor.shutdown(wait=False, cancel_futures=True)

    def _provision_user_sync(
        self,
        claims: CasdoorClaims,
        deadline: float | None = None,
        cancelled: threading.Event | None = None,
        budget_seconds: float | None = None,
    ) -> User:
        result = self._user_db.ensure_casdoor_user_with_result(
            claims.sub,
            _provision_username(claims),
            claims.picture,
            **({"display_name": claims.name} if (claims.name or "").strip() else {}),
            deadline=deadline,
            cancelled=cancelled,
            budget_seconds=budget_seconds,
        )
        if self._is_mock_mode and not (cancelled is not None and cancelled.is_set()):
            self._ensure_mock_api_key(result.user, claims)
        return result.user

    def _ensure_mock_api_key(self, user: User, claims: CasdoorClaims) -> None:
        try:
            plaintext = get_auth().issue_personal_access_token(
                claims,
                name=_MOCK_AUTO_API_KEY_NAME,
            )
        except Exception:
            logger.warning(
                "failed to issue mock mode api key for user %s",
                user.id,
                exc_info=True,
            )
            return
        if self._api_key_store.lookup_by_plaintext(plaintext) is not None:
            return
        try:
            self._api_key_store.create_with_plaintext(
                user.id,
                _MOCK_AUTO_API_KEY_NAME,
                plaintext,
            )
        except (ApiKeyAlreadyExists, ApiKeyQuotaExceeded):
            return
        except Exception:
            logger.warning(
                "failed to create mock mode api key for user %s",
                user.id,
                exc_info=True,
            )


def init_auth(user_db: UserDB) -> None:
    """app 启动时 eager 构造 BladeAuth。``app.py`` 的 create_app 里调一次。"""
    globals()["_auth"] = _build_auth(user_db)


async def close_auth() -> None:
    """Drain user provisioning and close OAuth before lifespan disposes DBs."""
    global _auth, _auth_http_client
    auth = _auth
    client = _auth_http_client
    _auth = None
    _auth_http_client = None
    if auth is not None and isinstance(auth.provisioner, BladeAgentProvisioner):
        await auth.provisioner.aclose()
    if client is not None and not client.is_closed:
        await client.aclose()


def get_auth() -> BladeAuth[User]:
    if _auth is None:
        raise RuntimeError("auth not initialized; call init_auth() at startup")
    return _auth


async def verify_and_provision(token: str) -> tuple[User, CasdoorClaims]:
    """Share in-flight verification only; successful identities are never cached here."""
    if token.startswith(KEY_PREFIX) and not token.startswith(KEY_V3_PREFIX):
        raise InvalidTokenError("Legacy user API keys are no longer supported")
    with _verify_provision_lock:
        inflight = _verify_provision_inflight.get(token)
        if inflight is not None and inflight.task.cancelling():
            raise AuthRefreshBusy()
        if inflight is None:
            if len(_verify_provision_inflight) >= _VERIFY_PROVISION_REFRESH_CAPACITY:
                raise AuthRefreshBusy()
            task = asyncio.create_task(_refresh_verify_and_provision(token))
            task.add_done_callback(lambda done: _finalize_inflight_task(token, done))
            inflight = _VerifyProvisionWork(task)
            _verify_provision_inflight[token] = inflight
        inflight.waiters += 1
    try:
        return await asyncio.shield(inflight.task)
    finally:
        with _verify_provision_lock:
            inflight.waiters -= 1
            if not inflight.waiters and not inflight.task.done():
                inflight.task.cancel()


class AuthDependencyUnavailable(AuthRefreshBusy):
    def __init__(self, status_code: int = 503, retry_after: str | None = None) -> None:
        if retry_after and retry_after.isdecimal():
            self.retry_after_seconds = int(retry_after)
        HTTPException.__init__(
            self, status_code, "Authentication service unavailable",
            headers={"Retry-After": retry_after} if retry_after else None,
        )


async def _preserve_auth_upstream_error(response: httpx.Response) -> None:
    if response.request.url.path.endswith("/oauth/introspect"):
        return
    # The BO SDK maps token-exchange HTTP errors to a rejected refresh and
    # expires both cookies. Keep upstream server failures retryable.
    if response.status_code in (429, 503) or (
        response.status_code >= 500 and response.request.method == "POST"
    ):
        raise AuthDependencyUnavailable(
            response.status_code, response.headers.get("retry-after"),
        )

    if response.status_code in (400, 401, 403) and response.request.method == "POST":
        # An OAuth client secret can be rotated independently of the user's
        # grant. Only a rejected user grant should end a browser login.
        await response.aread()
        try:
            error = response.json()
        except ValueError:
            error = None
        if isinstance(error, dict) and error.get("error") == "invalid_client":
            raise AuthDependencyUnavailable(502)
        if response.status_code == 403 and isinstance(error, dict) and error.get("error") == "access_denied":
            # BO checks concurrent-session quota before consuming the refresh
            # grant. Keep the cookie so the same page can retry after a slot opens.
            if parse_qs(await response.request.aread()).get(b"grant_type") == [b"refresh_token"]:
                raise AuthDependencyUnavailable(429, response.headers.get("retry-after"))

    if response.status_code == 200 and response.request.url.path.endswith("/api/v1/pat/userinfo"):
        await response.aread()
        try:
            payload = response.json()
        except ValueError as exc:
            raise AuthDependencyUnavailable(502) from exc
        if (
            not isinstance(payload, dict)
            or payload.get("typ") != "pat"
            or not isinstance(payload.get("sub"), str)
            or not payload["sub"].strip()
        ):
            raise AuthDependencyUnavailable(502)
        if "exp" not in payload:
            return
        exp = payload["exp"]
        if (
            isinstance(exp, bool) or not isinstance(exp, (int, float))
            or exp <= 0 or exp >= 2**63 or not math.isfinite(exp)
        ):
            raise AuthDependencyUnavailable(502)
        if exp <= time.time():
            raise InvalidTokenError("PAT has expired")


def require_current_user_key(token: str, store: ApiKeyStore) -> None:
    """All credential sources share the same legacy/revocation decision."""
    if not token.startswith(KEY_PREFIX):
        return
    if not token.startswith(KEY_V3_PREFIX):
        raise InvalidTokenError("Legacy user API keys are no longer supported")
    if store.is_revoked_plaintext(token):
        raise InvalidTokenError("API key revoked")


async def _refresh_verify_and_provision(token: str) -> tuple[User, CasdoorClaims]:
    auth = get_auth()
    try:
        claims = await auth.verify(token)
    except JwksUnavailableError as exc:
        cause = exc.__cause__
        if isinstance(cause, AuthRefreshBusy):
            raise AuthDependencyUnavailable(
                cause.status_code, (cause.headers or {}).get("Retry-After"),
            ) from exc
        if isinstance(cause, httpx.HTTPStatusError) and cause.response.status_code in (429, 503):
            raise AuthDependencyUnavailable(
                cause.response.status_code, cause.response.headers.get("Retry-After"),
            ) from exc
        raise AuthDependencyUnavailable(502) from exc
    except httpx.HTTPError as exc:
        raise AuthDependencyUnavailable(502) from exc
    try:
        user = await auth.provision(claims)
    except HTTPException as exc:
        if exc.status_code in (429, 503):
            raise AuthDependencyUnavailable(
                exc.status_code, (exc.headers or {}).get("Retry-After"),
            ) from exc
        raise
    return user, claims


def _finalize_inflight_task(
    token: str, task: asyncio.Task[tuple[User, CasdoorClaims]],
) -> None:
    if not task.cancelled():
        task.exception()
    with _verify_provision_lock:
        current = _verify_provision_inflight.get(token)
        if current is not None and current.task is task:
            _verify_provision_inflight.pop(token, None)


def _is_production() -> bool:
    return os.environ.get("BLADE_ENV", "").strip().lower() == "production"


def _enforce_fail_close_startup_guards(config: AuthConfig) -> None:
    """启动期硬失败守卫（spec 260707-license-fail-close）。

    在生产环境把两类"能静默绕过 license 的部署形态"提前拦成启动失败，而不是等到
    运行期才 fail-open 放行：
      1. mock 模式：``oauth.mock`` 短路真实鉴权，生产禁止（dev/local 保留）。
      2. license 门未配置：URL / service token 缺失会让运行期校验退化成 unknown，
         生产必须配齐（配齐后运行期 fail-close 仍是第二道防线）。
    """
    if not _is_production():
        return

    if bool(getattr(config.oauth, "mock", False)):
        raise RuntimeError(
            "BLADE_ENV=production 下禁止 mock 模式（oauth.mock=true）——"
            "mock 会短路真实鉴权与 license 校验。请在生产配置里设 oauth.mock=false。"
        )

    missing: list[str] = []
    if not optional_service_url("oauth"):
        missing.append("BLADE_SERVICE_OAUTH_URL")
    if not os.environ.get("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "").strip():
        missing.append("BLADE_AGENT_LICENSE_SERVICE_TOKEN")
    if missing:
        raise RuntimeError(
            f"BLADE_ENV=production 下 license 门必需的环境变量缺失: {', '.join(missing)}。"
            "缺失会导致 license 校验退化为放行。请在部署环境配齐。"
        )


def _build_auth(user_db: UserDB) -> BladeAuth[User]:
    config = load_auth_config()
    _enforce_fail_close_startup_guards(config)
    return BladeAuth(
        config,
        provisioner=BladeAgentProvisioner(
            user_db,
            is_mock_mode=bool(getattr(config.oauth, "mock", False)),
        ),
        http_client=_get_auth_http_client(),
    )


def _get_auth_http_client() -> httpx.AsyncClient:
    global _auth_http_client
    if _auth_http_client is None or _auth_http_client.is_closed:
        _auth_http_client = httpx.AsyncClient(
            timeout=_OAUTH_HTTP_TIMEOUT,
            limits=_OAUTH_HTTP_LIMITS,
            event_hooks={"response": [_preserve_auth_upstream_error]},
        )
    return _auth_http_client


def load_auth_config() -> AuthConfig:
    """从 yaml 文件加载 SDK 配置。

    路径发现优先级：

    1. ``OAUTH_CONFIG_YAML_PATH``：运维显式覆盖，最高优先级
    2. ``OAUTH_CONFIG_YAML_DEFAULT_PATH``：镜像内置兜底（Dockerfile 设为
       ``/app/oauth_config.yaml``，COPY 自 ``configs/oauth_config.mock.yaml``，
       让裸 ``docker run`` 默认走 mock 模式 + 静态登录页可用）
    3. 仓库根目录 ``configs/oauth_config.yaml``：本地开发兜底（已加 .gitignore，
       从 ``configs/oauth_config.example.yaml`` 拷一份再按环境改）
    """
    raw_path = (
        os.environ.get("OAUTH_CONFIG_YAML_PATH", "").strip()
        or os.environ.get("OAUTH_CONFIG_YAML_DEFAULT_PATH", "").strip()
    )
    if raw_path:
        path = Path(raw_path).expanduser()
    else:
        path = _resolve_repo_root() / _OAUTH_CONFIG_YAML_DEFAULT
    if not path.is_absolute():
        path = (Path.cwd() / path).resolve()
    if not path.exists():
        raise RuntimeError(
            f"oauth config yaml not found: {path}. "
            "设置 OAUTH_CONFIG_YAML_PATH 指向 yaml 文件，或把 "
            "`configs/oauth_config.example.yaml` 拷到 `configs/oauth_config.yaml`。"
        )
    config = AuthConfig.from_yaml(path)
    if not config.oauth.mock:
        try:
            config.oauth.internal_endpoint = service_url("oauth")
        except ServiceNotConfigured as exc:
            raise RuntimeError(
                "非 mock 认证必须配置 BLADE_SERVICE_OAUTH_URL"
            ) from exc
    return config


def resolve_session_secret(config: AuthConfig) -> str:
    """Starlette SessionMiddleware 的 secret_key。

    OAuth state session 只在 ``/login → /callback`` 之间短暂存活，不参与 JWT 签发；
    运维没配 ``BLADE_AUTH_SESSION_SECRET`` 时回落到 OAuth client secret，
    让本地启动能跑起来，同时打一条 warning。
    """
    explicit = os.environ.get("BLADE_AUTH_SESSION_SECRET", "").strip()
    if explicit:
        return explicit
    logger.warning("BLADE_AUTH_SESSION_SECRET is unset; falling back to oauth.client_secret")
    return config.oauth.client_secret


def _connection_without_bearer(request: Request) -> Request:
    """去掉 ``Authorization`` 头之后的同源连接视图。

    SDK 的 ``_extract_token`` 读到 Bearer 就直接返回、不再看 cookie，也没留开关，
    只能在进 SDK 之前把这个头摘掉。``scope["state"]`` 仍与原连接共用同一个 dict，
    SDK 写回的鉴权结果照样落在原请求上。
    """
    headers = request.scope.get("headers") or []
    kept = [
        (name, value) for name, value in headers if name.lower() != b"authorization"
    ]
    if len(kept) == len(headers):
        return request
    request.scope.setdefault("state", {})
    scope = dict(request.scope)
    scope["headers"] = kept
    # HTTPConnection 同时覆盖 http 和 websocket 两种 scope；SDK 只用到 headers /
    # query_params / cookies / state，这几样它都有。
    return HTTPConnection(scope)  # type: ignore[return-value]


def extract_bearer_credential(header: str | None) -> str | None:
    """Select one Bearer value; None is another scheme, empty is invalid Bearer."""
    parts = (header or "").strip().split(None, 1)
    if not parts or parts[0].lower() != "bearer":
        return None
    return parts[1].strip() if len(parts) == 2 else ""


def select_request_credential(
    request: HTTPConnection, config: AuthConfig, allow_query_token: bool = False,
) -> tuple[str | None, str | None]:
    token = extract_bearer_credential(request.headers.get("authorization"))
    if token is not None:
        if not token:
            raise HTTPException(401, "Unauthorized")
        return token, "bearer"
    if allow_query_token:
        token = request.query_params.get("token", "").strip()
        if token:
            return token, "query"
    if request.url.path.startswith("/api/auth/sdk/"):
        sandbox_token = request.cookies.get("blade_sdk_pat", "").strip()
        if sandbox_token.startswith("ba-purpose-v1."):
            return sandbox_token, "cookie"
    token = read_session_token(request, config)
    return (token, "cookie") if token else (None, None)


def credential_purpose(request: Request, auth: AuthenticatedUser, *, interactive: str = "backend") -> str:
    """Keep the authority of a verified credential when exchanging host tokens."""
    claims = auth.claims
    if not isinstance(claims, dict) or claims.get("act") or claims.get("typ") == "service" or str(claims.get("sub", "")).startswith("client:"):
        return "runtime"
    token = getattr(request.state, "blade_auth_token", "")
    source = getattr(request.state, "blade_auth_source", None)
    if not token or source not in {"bearer", "query", "cookie"}:
        return "runtime"
    # Only the credential verified for this request can carry exchange authority.
    purpose = getattr(request.state, "credential_purpose", "")
    if purpose in {"owner", "backend", "runtime"}:
        return purpose
    if token.startswith("ba-purpose-v1."):
        return "runtime"
    if token.startswith(KEY_PREFIX) and not token.startswith(KEY_V3_PREFIX + "web-"):
        return "runtime"
    return interactive


async def authenticate_request(
    request: Request,
    *,
    allow_query_token: bool = False,
    ignore_bearer_header: bool = False,
) -> AuthenticatedUser:
    """Query-token / header / cookie 统一的请求级身份解析。

    ``BladeAuth.require() / .current()`` 只认 Authorization + cookie；blade-agent
    还有若干 ``?token=`` 场景（图片下载、SSE 等），本地选择凭证后调用 SDK
    验证并落地用户：拿到失效 cookie 时自动回 ``Set-Cookie; Max-Age=0``
    清掉，行为与 ``/me`` 一致。

    ``ignore_bearer_header=True`` 让本次解析完全不看 ``Authorization``。给应用代理
    路由用：那些 host 上的 ``Authorization`` 属于上游应用自己的鉴权，平台只认自己
    种在该子域上的 cookie。

    若 :class:`api_key_middleware.ApiKeyAuthMiddleware` 已识别 Bearer 并注入
    ``request.state.api_key_user``，则直接构造 ``AuthenticatedUser`` 返回，
    跳过 SDK 解析（API key 优先于 cookie，符合 spec 需求 5.3）。
    """
    if not ignore_bearer_header:
        from .anonymous_sessions import authenticate_anonymous_request

        anonymous = await authenticate_anonymous_request(request, allow_query_token=allow_query_token)
        if anonymous is not None:
            return anonymous
    api_key_user: User | None = getattr(request.state, "api_key_user", None)
    if api_key_user is not None and not ignore_bearer_header:
        require_http_user_capacity(request, api_key_user.id)
        api_key_token = getattr(request.state, "api_key_token", "")
        api_key_claims = getattr(request.state, "api_key_claims", None)
        downstream_token = api_key_token
        await enforce_license(downstream_token)
        return AuthenticatedUser(
            user_id=api_key_user.id,
            username=api_key_user.username,
            display_name=api_key_user.display_name,
            avatar_url=api_key_user.avatar_url,
            token=downstream_token,
            claims=api_key_claims if isinstance(api_key_claims, dict) else {"sub": api_key_user.id, "email": None},
            via_api_key=True,
        )

    if ignore_bearer_header:
        request = _connection_without_bearer(request)

    auth = get_auth()
    from .deps import get_api_key_store

    token, source = select_request_credential(request, auth.config, allow_query_token)
    if token is None:
        raise HTTPException(401, "Unauthorized")
    from .purpose_credentials import open_credential, runtime_request_allowed
    from .service_auth import _load_or_create_key

    wire_token = token
    try:
        purpose, token = open_credential(_load_or_create_key(), token) if token.startswith("ba-purpose-v1.") else ("", token)
    except ValueError as exc:
        raise HTTPException(401, "Unauthorized") from exc
    if purpose == "runtime" and not runtime_request_allowed(request.method, request.url.path):
        raise HTTPException(403, "Sandbox credentials cannot change owner settings or manage credentials")
    try:
        if token.startswith(KEY_PREFIX):
            await asyncio.to_thread(require_current_user_key, token, get_api_key_store())
        user, claims = await verify_and_provision(token)
    except (InvalidTokenError, HTTPException) as exc:
        if isinstance(exc, HTTPException) and exc.status_code != 401:
            raise
        headers = None
        if source == "cookie":
            response = Response()
            clear_session_cookie(response, auth.config)
            headers = {"Set-Cookie": response.headers["set-cookie"]}
        raise HTTPException(401, "Unauthorized", headers=headers) from exc
    require_http_user_capacity(request, user.id)
    await enforce_license(token)
    # Downstream calls use the inner token; clients must retain its authority envelope.
    request.state.blade_auth_wire_token = wire_token
    request.state.blade_auth_token = token
    request.state.blade_auth_claims = claims
    request.state.blade_auth_user = user
    request.state.blade_auth_source = source
    request.state.credential_purpose = purpose
    return AuthenticatedUser(
        user_id=user.id,
        username=user.username,
        display_name=getattr(user, "display_name", None),
        avatar_url=user.avatar_url,
        token=token,
        claims=claims_to_dict(claims),
    )


def _resolve_repo_root() -> Path:
    return Path(__file__).resolve().parents[4]
