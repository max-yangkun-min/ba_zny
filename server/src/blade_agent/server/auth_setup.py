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
from http.cookies import CookieError, SimpleCookie
from pathlib import Path
from typing import Any

from blade_auth_client import AuthConfig, BladeAuth, CasdoorClaims, LazyProvisioner
from blade_auth_client.fastapi.deps import (
    authenticate_request as sdk_authenticate_request,
)
from fastapi import HTTPException, Request, status

from .api_keys import ApiKeyQuotaExceeded, ApiKeyStore
from .auth import AuthenticatedUser, User, UserDB

logger = logging.getLogger(__name__)

_OAUTH_CONFIG_YAML_DEFAULT = "configs/oauth_config.yaml"

_auth: BladeAuth[User] | None = None


class BladeAgentProvisioner(LazyProvisioner[User]):
    """按 CasdoorClaims 在本地 users / oauth_accounts 表做 idempotent upsert。

    SDK 每个受保护请求都会调一次 provisioner，实现必须轻量 + 幂等 —— 重活
    （欢迎邮件、审计日志）要放在 ``if binding is None:`` 分支里。
    """

    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db
        self._api_key_store = ApiKeyStore(user_db._db_path)

    async def provision_user(self, claims: CasdoorClaims) -> User:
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
        )
        if result.was_created:
            try:
                self._api_key_store.create(result.user.id, "系统自动创建")
            except ApiKeyQuotaExceeded:
                logger.warning("auto api key quota exceeded for new user %s", result.user.id)
            except Exception:  # noqa: BLE001 — 自动建 token 是兜底功能，绝不能阻断登录
                logger.warning(
                    "auto api key creation failed for new user %s (non-fatal)",
                    result.user.id,
                    exc_info=True,
                )
        return result.user


def init_auth(user_db: UserDB) -> None:
    """app 启动时 eager 构造 BladeAuth。``app.py`` 的 create_app 里调一次。"""
    globals()["_auth"] = _build_auth(user_db)


def get_auth() -> BladeAuth[User]:
    if _auth is None:
        raise RuntimeError("auth not initialized; call init_auth() at startup")
    return _auth


def _build_auth(user_db: UserDB) -> BladeAuth[User]:
    return BladeAuth(
        load_auth_config(),
        provisioner=BladeAgentProvisioner(user_db),
        me_serializer=_build_me_serializer(user_db),
    )


def _build_me_serializer(user_db: UserDB):
    def _serialize_me(user: User, claims: CasdoorClaims | None, request: Request) -> dict[str, Any]:
        email = getattr(claims, "email", None)
        is_admin = user_db.ensure_admin_from_env_or_bootstrap(user.id, email=email)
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
    return AuthConfig.from_yaml(path)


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


async def authenticate_request(
    request: Request,
    *,
    allow_query_token: bool = False,
) -> AuthenticatedUser:
    """Query-token / header / cookie 统一的请求级身份解析。

    ``BladeAuth.require() / .current()`` 只认 Authorization + cookie；blade-agent
    还有若干 ``?token=`` 场景（图片下载、SSE 等），保留本地入口并复用 SDK
    ``authenticate_request``：拿到失效 cookie 时自动回 ``Set-Cookie; Max-Age=0``
    清掉，行为与 ``/me`` 一致。

    若 :class:`api_key_middleware.ApiKeyAuthMiddleware` 已识别 Bearer 并注入
    ``request.state.api_key_user``，则直接构造 ``AuthenticatedUser`` 返回，
    跳过 SDK 解析（API key 优先于 cookie，符合 spec 需求 5.3）。
    """
    api_key_user: User | None = getattr(request.state, "api_key_user", None)
    if api_key_user is not None:
        return AuthenticatedUser(
            user_id=api_key_user.id,
            username=api_key_user.username,
            avatar_url=api_key_user.avatar_url,
            token="",
            claims={"sub": api_key_user.id, "email": None},
        )

    auth = get_auth()
    # 访问 lazy props 一次，确保内部 _verifier / _oidc 已构造（测试里会 monkeypatch）
    _ = auth.config
    authenticated = await sdk_authenticate_request(
        request,
        auth.config,
        auth._verifier,  # type: ignore[attr-defined]
        auth.provisioner,
        allow_query_token=allow_query_token,
    )
    if authenticated is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Unauthorized",
        )
    user, claims, token = authenticated
    return AuthenticatedUser(
        user_id=user.id,
        username=user.username,
        avatar_url=user.avatar_url,
        token=token,
        claims={"sub": claims.sub, "email": claims.email},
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
