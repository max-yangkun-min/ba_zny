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
import time
import asyncio
import inspect
from http.cookies import CookieError, SimpleCookie
from pathlib import Path
from typing import Any

import httpx

from blade_auth_client import AuthConfig, BladeAuth, CasdoorClaims, LazyProvisioner
from blade_auth_client.fastapi.deps import (
    authenticate_request as sdk_authenticate_request,
)
from blade_agent.host.service_endpoints import (
    ServiceNotConfigured,
    optional_service_url,
    service_url,
)
from fastapi import HTTPException, Request, status
from starlette.requests import HTTPConnection

from .api_keys import ApiKeyAlreadyExists, ApiKeyQuotaExceeded, ApiKeyStore
from .auth import UserProvisionBusy, AuthenticatedUser, User, UserDB, claims_to_dict, platform_admin_claim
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
_VERIFY_PROVISION_CACHE_FRESH_TTL_SECS = float(
    os.environ.get("BLADE_AUTH_VERIFY_CACHE_FRESH_TTL_SECS", "60")
)
_VERIFY_PROVISION_CACHE_STALE_TTL_SECS = float(
    os.environ.get("BLADE_AUTH_VERIFY_CACHE_STALE_TTL_SECS", "120")
)
_VERIFY_PROVISION_CACHE_MAX_ENTRIES = int(
    os.environ.get("BLADE_AUTH_VERIFY_CACHE_MAX_ENTRIES", "8192")
)


class _VerifyProvisionCacheEntry:
    def __init__(
        self,
        *,
        user: User,
        claims: CasdoorClaims,
        fresh_until: float,
        stale_until: float,
    ) -> None:
        self.user = user
        self.claims = claims
        self.fresh_until = fresh_until
        self.stale_until = stale_until


_verify_provision_cache: dict[str, _VerifyProvisionCacheEntry] = {}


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
        self, task: asyncio.Task[tuple[User, CasdoorClaims]], *, background: bool,
    ) -> None:
        self.task = task
        self.background = background
        self.waiters = 0


_VERIFY_PROVISION_REFRESH_CAPACITY = 20
_verify_provision_inflight: dict[str, _VerifyProvisionWork] = {}
_verify_provision_cache_lock = threading.Lock()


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

    async def provision_user(self, claims: CasdoorClaims) -> User:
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
                return await asyncio.shield(work)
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

    def _provision_user_sync(self, claims: CasdoorClaims, deadline: float | None = None, cancelled: threading.Event | None = None) -> User:
        # 只做本地 users / oauth_accounts 表的幂等 upsert。
        # 不再自签 blade-agent 自己的 PAT —— 用户凭证统一由 blade-oauth 签发的
        # sk-blade-v3- PAT 提供，blade-agent 通过 blade-oauth 中心化校验即可。
        # 唯一例外是 mock 模式：本地开发没有 blade-oauth，需要一个本地 key 供 blade deploy 使用。
        username = (
            claims.preferred_username
            or claims.name
            or claims.email
            or claims.sub
        )
        result = self._user_db.ensure_casdoor_user_with_result(
            claims.sub,
            username,
            claims.picture,
            display_name=claims.name, deadline=deadline, cancelled=cancelled,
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


async def verify_and_provision_cached(token: str) -> tuple[User, CasdoorClaims]:
    """Verify/provision with process-local SWR cache.

    Fresh window returns cached data directly.
    Stale window returns cached data and kicks off at most one background refresh.
    Hard-expired entries block on a singleflight refresh.
    """
    now = time.monotonic()
    with _verify_provision_cache_lock:
        cached = _verify_provision_cache.get(token)
        if cached is not None:
            if cached.fresh_until > now:
                return cached.user, cached.claims
            if cached.stale_until > now:
                _ensure_refresh_task_locked(token, background=True)
                return cached.user, cached.claims
        inflight = _ensure_refresh_task_locked(token, background=False)
        if inflight is None:
            raise AuthRefreshBusy()
        inflight.waiters += 1
    try:
        return await asyncio.shield(inflight.task)
    finally:
        with _verify_provision_cache_lock:
            inflight.waiters -= 1
            if (
                not inflight.waiters and not inflight.background
                and not inflight.task.done()
            ):
                inflight.task.cancel()


async def _refresh_verify_and_provision(token: str) -> tuple[User, CasdoorClaims]:
    auth = get_auth()
    claims = await auth.verify(token)
    user = await auth.provision(claims)

    now = time.monotonic()
    fresh_ttl = max(0.0, _VERIFY_PROVISION_CACHE_FRESH_TTL_SECS)
    stale_ttl = max(fresh_ttl, _VERIFY_PROVISION_CACHE_STALE_TTL_SECS)
    entry = _VerifyProvisionCacheEntry(
        user=user,
        claims=claims,
        fresh_until=now + fresh_ttl,
        stale_until=now + stale_ttl,
    )
    with _verify_provision_cache_lock:
        _verify_provision_cache[token] = entry
        _prune_verify_provision_cache_locked(now)
    return user, claims


def _ensure_refresh_task_locked(
    token: str, *, background: bool,
) -> _VerifyProvisionWork | None:
    inflight = _verify_provision_inflight.get(token)
    if inflight is not None:
        if inflight.task.cancelling():
            return None
        inflight.background = inflight.background or background
        return inflight
    if len(_verify_provision_inflight) >= _VERIFY_PROVISION_REFRESH_CAPACITY:
        return None
    task = asyncio.create_task(_refresh_verify_and_provision(token))
    task.add_done_callback(lambda done: _finalize_inflight_task(token, done))
    work = _VerifyProvisionWork(task, background=background)
    _verify_provision_inflight[token] = work
    return work


def _finalize_inflight_task(
    token: str,
    task: asyncio.Task[tuple[User, CasdoorClaims]],
) -> None:
    try:
        exc = task.exception()
    except asyncio.CancelledError:
        exc = None
    if exc is not None:
        logger.warning("verify/provision cache refresh failed", exc_info=exc)
    with _verify_provision_cache_lock:
        current = _verify_provision_inflight.get(token)
        if current is not None and current.task is task and task.done():
            _verify_provision_inflight.pop(token, None)


def _prune_verify_provision_cache_locked(now: float) -> None:
    expired = [
        key for key, entry in _verify_provision_cache.items() if entry.stale_until <= now
    ]
    for key in expired:
        _verify_provision_cache.pop(key, None)
    if len(_verify_provision_cache) <= _VERIFY_PROVISION_CACHE_MAX_ENTRIES:
        return
    overflow = len(_verify_provision_cache) - _VERIFY_PROVISION_CACHE_MAX_ENTRIES
    oldest = sorted(
        _verify_provision_cache.items(),
        key=lambda item: item[1].stale_until,
    )
    for key, _entry in oldest[:overflow]:
        _verify_provision_cache.pop(key, None)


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


async def authenticate_request(
    request: Request,
    *,
    allow_query_token: bool = False,
    ignore_bearer_header: bool = False,
) -> AuthenticatedUser:
    """Query-token / header / cookie 统一的请求级身份解析。

    ``BladeAuth.require() / .current()`` 只认 Authorization + cookie；blade-agent
    还有若干 ``?token=`` 场景（图片下载、SSE 等），保留本地入口并复用 SDK
    ``authenticate_request``：拿到失效 cookie 时自动回 ``Set-Cookie; Max-Age=0``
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
        # v2 PAT 可被下游 Skill Registry 直接识别；legacy 本地 key 仍需换成
        # 下游可验证的 JWT（cookie JWT → mock mint → client_credentials）。
        downstream_token = (
            api_key_token
            if isinstance(api_key_token, str) and api_key_token
            else _resolve_downstream_token_for_api_key(request, api_key_user)
        )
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
    # 访问 lazy props 一次，确保内部 _verifier / _oidc 已构造（测试里会 monkeypatch）
    _ = auth.config
    auth_kwargs: dict[str, Any] = {
        "allow_query_token": allow_query_token,
        "pat_manager": auth._pat,  # type: ignore[attr-defined]
    }
    # blade-auth-client 0.4.15 validates blade-oauth's central session on every
    # cookie request. Keep source compatibility with 0.4.14 used by tests and
    # older developer environments, where this keyword did not exist yet.
    if "session_client" in inspect.signature(sdk_authenticate_request).parameters:
        auth_kwargs["session_client"] = getattr(auth, "_session", None)
    authenticated = await sdk_authenticate_request(
        request,
        auth.config,
        auth._verifier,  # type: ignore[attr-defined]
        auth.provisioner,
        **auth_kwargs,
    )
    if authenticated is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Unauthorized",
        )
    user, claims, token = authenticated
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


# ── API Key → downstream JWT ────────────────────────

_service_token_cache: dict[str, tuple[str, float]] = {}  # {cache_key: (token, expires_at)}
_service_token_lock = threading.Lock()
_SERVICE_TOKEN_MARGIN = 60  # 提前 60 秒刷新


def _resolve_downstream_token_for_api_key(request: "Request", user: "User") -> str:
    """为 API Key 认证的请求构造下游服务可用的 JWT。

    三级 fallback：
    1. cookie 里的 JWT（用户浏览器同时带了 cookie + API Key）
    2. mock 模式：用 LocalCasdoor 铸 JWT
    3. 生产 Casdoor：用 client_credentials 换 service JWT（缓存复用）
    """
    auth = get_auth()

    # 1. 尝试从 cookie 取
    cookie_name = auth.config.cookie.name
    raw_cookie = request.cookies.get(cookie_name, "")
    if raw_cookie:
        return raw_cookie

    # 2. mock 模式
    local_casdoor = getattr(auth, "_local_casdoor", None)
    if local_casdoor is not None:
        return local_casdoor.mint_token()

    # 3. 生产 Casdoor：client_credentials
    return _get_service_token(auth.config)


def _resolve_downstream_token_for_api_key_socket(
    environ: dict[str, Any], user: "User",
) -> str:
    """Socket.IO 版本：从 HTTP_COOKIE 或 mock/client_credentials 获取 JWT。"""
    auth = get_auth()

    # 1. 尝试从 cookie 取
    cookie_name = auth.config.cookie.name
    raw_cookie_header = environ.get("HTTP_COOKIE", "")
    if raw_cookie_header:
        jar = SimpleCookie()
        try:
            jar.load(raw_cookie_header)
            morsel = jar.get(cookie_name)
            if morsel and morsel.value.strip():
                return morsel.value.strip()
        except CookieError:
            pass

    # 2. mock 模式
    local_casdoor = getattr(auth, "_local_casdoor", None)
    if local_casdoor is not None:
        return local_casdoor.mint_token()

    # 3. 生产 Casdoor: client_credentials
    return _get_service_token(auth.config)


def _get_service_token(config: "AuthConfig") -> str:
    """用 client_credentials 向 Casdoor 换 service JWT，带缓存。"""
    cache_key = config.oauth.client_id
    now = time.time()

    with _service_token_lock:
        cached = _service_token_cache.get(cache_key)
        if cached and cached[1] > now:
            return cached[0]

    # 缓存失效，请求新 token
    try:
        token, expires_in = _fetch_client_credentials_token(config)
        expires_at = now + (expires_in or 3600) - _SERVICE_TOKEN_MARGIN
        with _service_token_lock:
            _service_token_cache[cache_key] = (token, expires_at)
        return token
    except Exception:
        logger.warning("client_credentials token 获取失败", exc_info=True)
        return ""


def _fetch_client_credentials_token(config: "AuthConfig") -> tuple[str, int | None]:
    """同步调用 Casdoor token endpoint，grant_type=client_credentials。"""
    from blade_auth_client.casdoor.client import TOKEN_PATH

    endpoint = config.oauth.internal_endpoint.rstrip("/")
    resp = httpx.post(
        f"{endpoint}{TOKEN_PATH}",
        data={
            "grant_type": "client_credentials",
            "client_id": config.oauth.client_id,
            "client_secret": config.oauth.client_secret,
        },
        timeout=10.0,
    )
    resp.raise_for_status()
    payload = resp.json()
    # Casdoor 可能包裹在 data 字段里
    data = payload.get("data", payload) if isinstance(payload, dict) else payload
    access_token = data.get("access_token", "")
    expires_in = data.get("expires_in")
    if isinstance(expires_in, str) and expires_in.isdigit():
        expires_in = int(expires_in)
    elif not isinstance(expires_in, int):
        expires_in = None
    return access_token, expires_in
