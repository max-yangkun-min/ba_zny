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
from http.cookies import CookieError, SimpleCookie
from pathlib import Path
from typing import Any, Callable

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
    platform_admin_claim,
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

    def socketio_error(self) -> Exception:
        from socketio.exceptions import ConnectionRefusedError

        return ConnectionRefusedError(
            self.detail,
            {"code": "auth_busy", "status": self.status_code,
             "retry_after": self.retry_after_seconds},
        )


class _VerifyProvisionWork:
    def __init__(
        self, task: asyncio.Task[tuple[User, CasdoorClaims]],
    ) -> None:
        self.task = task
        self.waiters = 0


_VERIFY_PROVISION_REFRESH_CAPACITY = 20
_verify_provision_inflight: dict[str, _VerifyProvisionWork] = {}
_verify_provision_lock = threading.Lock()

# Long enough that a steady-state request never reaches the user database,
# short enough that editing a row by hand still takes effect on its own.
_PROVISION_CACHE_TTL_SECONDS = 300.0
_PROVISION_CACHE_MAX_ENTRIES = 4096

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
        self._provision_lock = asyncio.Lock()
        self.cache = ProvisionCache()

    async def provision_user(self, claims: CasdoorClaims) -> User:
        fingerprint = _provision_fingerprint(claims)
        cached = self.cache.get(fingerprint)
        if cached is not None:
            # Nothing below would have written anything for these claims, so the
            # domain lock, the shared thread pool and the connection pool all go
            # untouched. That is the whole point of the cache.
            return cached
        deadline = time.monotonic() + 0.5
        cancelled = threading.Event()
        acquired = False
        work = None
        try:
            async with asyncio.timeout(0.5):
                await self._provision_lock.acquire()
                acquired = True
                work = asyncio.get_running_loop().run_in_executor(
                    None, self._provision_user_sync, claims, deadline, cancelled,
                )
                work.add_done_callback(self._finish_provision)
                # Keep the slot until the synchronous worker exits, including
                # an in-progress commit. A retry then sees the stable binding.
                user = await asyncio.shield(work)
                self.cache.put(fingerprint, user)
                return user
        except (TimeoutError, UserProvisionBusy) as exc:
            cancelled.set()
            raise HTTPException(503, "user database is busy", headers={"Retry-After": "1"}) from exc
        except BaseException:
            cancelled.set()
            raise
        finally:
            if acquired and work is None:
                self._provision_lock.release()

    def _finish_provision(self, work: asyncio.Future[User]) -> None:
        self._provision_lock.release()
        # Retrieve failures even if the requesting task has been cancelled.
        if not work.cancelled():
            work.exception()

    def _provision_user_sync(
        self,
        claims: CasdoorClaims,
        deadline: float | None = None,
        cancelled: threading.Event | None = None,
        budget_seconds: float | None = None,
    ) -> User:
        # 只做本地 users / oauth_accounts 表的幂等 upsert。
        # 不再自签 blade-agent 自己的 PAT —— 用户凭证统一由 blade-oauth 签发的
        # sk-blade-v3- PAT 提供，blade-agent 通过 blade-oauth 中心化校验即可。
        # 唯一例外是 mock 模式：本地开发没有 blade-oauth，需要一个本地 key 供 blade deploy 使用。
        result = self._user_db.ensure_casdoor_user_with_result(
            claims.sub,
            _provision_username(claims),
            claims.picture,
            display_name=claims.name,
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
        # 判据是"这枚 mock token 在不在"，不是"有没有 key"。同一个库跑过真实模式时会
        # 留下随机的真 PAT，光看数量会以为已经有了，沙盒拿着它去调 mock 校验必然 401。
        if self._api_key_store.lookup_by_plaintext(plaintext) is not None:
            return
        try:
            self._api_key_store.create_with_plaintext(
                user.id,
                _MOCK_AUTO_API_KEY_NAME,
                plaintext,
            )
        except (ApiKeyAlreadyExists, ApiKeyQuotaExceeded):
            # Login must not restore a locally revoked fixed mock PAT.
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
    """关闭 OAuth 共享连接池；由应用 lifespan 在退出时调用。"""
    global _auth, _auth_http_client
    client = _auth_http_client
    _auth = None
    _auth_http_client = None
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
    # blade-auth-client 0.4.20 still classifies PAT 429 as an invalid credential.
    if response.request.url.path.endswith("/oauth/introspect"):
        return  # JWT offline verification keeps the SDK revocation fail-open policy.
    if response.status_code in (429, 503):
        raise AuthDependencyUnavailable(
            response.status_code, response.headers.get("retry-after"),
        )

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
            return  # Permanent PATs need not carry an expiry.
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
        # SDK JWKS fetch wraps response-hook errors; retain explicit overload
        # status instead of turning it into a generic network failure.
        cause = exc.__cause__
        if isinstance(cause, AuthRefreshBusy):
            raise AuthDependencyUnavailable(
                cause.status_code, (cause.headers or {}).get("Retry-After"),
            ) from exc
        if isinstance(cause, httpx.HTTPStatusError) and cause.response.status_code in (429, 503):
            # 0.4.20 shares the injected client with JWKS, so overload normally
            # arrives as the AuthRefreshBusy branch above. Keep this for
            # transports that carry no response hook.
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
    # Retrieve errors without logging token-bearing upstream exception strings.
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
        me_serializer=_build_me_serializer(user_db),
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


def _build_me_serializer(user_db: UserDB):
    def _serialize_me(user: User, claims: CasdoorClaims | None, request: Request) -> dict[str, Any]:
        email = getattr(claims, "email", None)
        is_admin = user_db.ensure_admin_from_env_or_bootstrap(
            user.id,
            email=email,
            platform_admin=platform_admin_claim(claims),
        )
        return {
            "id": user.id,
            "username": user.username,
            "display_name": (
                getattr(claims, "name", None)
                or getattr(claims, "preferred_username", None)
                or user.username
            ),
            "avatar_url": user.avatar_url or getattr(claims, "picture", None),
            "token": getattr(request.state, "blade_auth_token", None),
            "auth_type": "casdoor",
            "is_admin": is_admin,
        }

    return _serialize_me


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
        # An explicitly empty Bearer must not select another cookie identity.
        if not token:
            raise HTTPException(401, "Unauthorized")
        return token, "bearer"
    if allow_query_token:
        token = request.query_params.get("token", "").strip()
        if token:
            return token, "query"
    token = read_session_token(request, config)
    return (token, "cookie") if token else (None, None)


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
    api_key_user: User | None = getattr(request.state, "api_key_user", None)
    # api key 同样来自 Authorization 头，ignore_bearer_header 一并盖住它。
    if api_key_user is not None and not ignore_bearer_header:
        require_http_user_capacity(request, api_key_user.id)
        api_key_token = getattr(request.state, "api_key_token", "")
        api_key_claims = getattr(request.state, "api_key_claims", None)
        downstream_token = api_key_token
        # 整机 license 门：证书无效即拦（含 API key 访问路径）。
        await enforce_license(downstream_token)
        return AuthenticatedUser(
            user_id=api_key_user.id,
            username=api_key_user.username,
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
    try:
        if token.startswith(KEY_PREFIX):
            require_current_user_key(token, get_api_key_store())
        user, claims = await verify_and_provision(token)
        if token.startswith(KEY_PREFIX):
            require_current_user_key(token, get_api_key_store())
    except (InvalidTokenError, HTTPException) as exc:
        if isinstance(exc, HTTPException) and exc.status_code != 401:
            raise
        headers = None
        if source == "cookie":
            response = Response()
            clear_session_cookie(response, auth.config)
            headers = {"Set-Cookie": response.headers["set-cookie"]}
        raise HTTPException(401, "Unauthorized", headers=headers) from exc
    request.state.blade_auth_token = token
    request.state.blade_auth_claims = claims
    request.state.blade_auth_user = user
    request.state.blade_auth_source = source
    require_http_user_capacity(request, user.id)
    # 整机 license 门：证书无效即拦（cookie / header / query-token 全路径）。
    await enforce_license(token)
    return AuthenticatedUser(
        user_id=user.id,
        username=user.username,
        avatar_url=user.avatar_url,
        token=token,
        claims=claims_to_dict(claims),
    )


def extract_socket_token(environ: dict[str, Any], auth: Any | None, cookie_name: str) -> str | None:
    """Socket.IO 连接期从 auth payload / HTTP_COOKIE 里拆 token。

    SimpleCookie.load 遇到 malformed Cookie header（如 ``Cookie: a,b=1``）会抛
    ``CookieError``。Socket.IO 握手层不该被这种坏 cookie 整出噪声异常，所以
    这里把 parse 失败当作"取不到 token"处理，让上层 connect 走正常的 reject 路径。
    """
    if isinstance(auth, dict):
        raw = auth.get("token")
        if isinstance(raw, str) and raw.strip():
            return raw.strip()

    raw_cookie = environ.get("HTTP_COOKIE")
    if not isinstance(raw_cookie, str) or not raw_cookie.strip():
        return None

    jar = SimpleCookie()
    try:
        jar.load(raw_cookie)
    except CookieError:
        return None
    morsel = jar.get(cookie_name)
    if morsel is None:
        return None
    value = morsel.value.strip()
    return value or None


def _resolve_repo_root() -> Path:
    # server/src/blade_agent/server/auth_setup.py → repo root
    return Path(__file__).resolve().parents[4]
