from __future__ import annotations

import os
import secrets
from urllib.parse import quote
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import RedirectResponse

from blade_agent.server.auth import create_token
from blade_agent.server.deps import get_user_db
from blade_agent.server.oauth import oauth
from blade_agent.server.oauth.consumer.providers import get_registered_providers
from blade_agent.server.oauth.models import OAuthUserInfo

router = APIRouter(prefix="/api/auth/oauth", tags=["oauth"])
_REDIRECT_URI_SESSION_PREFIX = "oauth_redirect_uri:"
_SESSION_USER_ID_KEY = "user_id"

USERINFO_MAPPERS = {
    "feishu": lambda info: OAuthUserInfo(
        provider_user_id=info["open_id"],
        union_id=info.get("union_id"),
        username=info["name"],
        avatar_url=info.get("picture") or info.get("avatar_url"),
    )
}


def _password_auth_enabled() -> bool:
    return os.environ.get("DISABLE_PASSWORD_AUTH", "").lower() != "true"


def _session_redirect_uri_key(provider: str, state: str) -> str:
    return f"{_REDIRECT_URI_SESSION_PREFIX}{provider}:{state}"


def _origin_from_url(value: str) -> str | None:
    parsed = urlsplit(value)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return None
    return f"{parsed.scheme}://{parsed.netloc}"


def _authorize_base_url(request: Request) -> str:
    callback_base = os.environ.get("OAUTH_CALLBACK_BASE_URL", "").rstrip("/")
    if callback_base:
        return callback_base
    return str(request.base_url).rstrip("/")


def _validate_redirect_uri(request: Request, redirect_uri: str) -> str:
    parsed = urlsplit(redirect_uri)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise HTTPException(400, "Invalid redirect_uri")

    redirect_origin = f"{parsed.scheme}://{parsed.netloc}"
    redirect_host = parsed.hostname or ""

    # localhost 任意端口直接放行（开发环境）
    if redirect_host in {"localhost", "127.0.0.1"}:
        return redirect_uri

    # 只信任服务端可控来源：当前 base_url + 环境变量白名单
    allowed_origins: set[str] = set()
    base_origin = _origin_from_url(str(request.base_url))
    if base_origin:
        allowed_origins.add(base_origin)
    configured_origins = os.environ.get("OAUTH_ALLOWED_REDIRECT_ORIGINS", "")
    allowed_origins.update(
        origin.strip().rstrip("/")
        for origin in configured_origins.split(",")
        if origin.strip()
    )
    if redirect_origin not in allowed_origins:
        raise HTTPException(400, "Untrusted redirect_uri")
    return redirect_uri


def _build_redirect_url(redirect_uri: str, *, token: str | None = None, error: str | None = None) -> str:
    separator = "&" if "?" in redirect_uri else "?"
    if error is not None:
        return f"{redirect_uri}{separator}error={quote(error, safe='')}"
    if token is not None:
        return f"{redirect_uri}{separator}token={quote(token, safe='')}"
    return redirect_uri


def _require_client(provider: str):
    if provider not in get_registered_providers():
        raise HTTPException(404, f"Unknown provider: {provider}")
    client = oauth.create_client(provider)
    if client is None:
        raise HTTPException(404, f"Unknown provider: {provider}")
    return client


@router.get("/providers")
def list_providers(request: Request):
    return {
        "providers": get_registered_providers(),
        "password_enabled": _password_auth_enabled(),
        "authorize_base_url": _authorize_base_url(request),
    }


@router.get("/{provider}/authorize")
async def authorize(provider: str, request: Request, redirect_uri: str):
    if not redirect_uri:
        raise HTTPException(400, "Missing redirect_uri")

    client = _require_client(provider)
    validated_redirect_uri = _validate_redirect_uri(request, redirect_uri)
    state = secrets.token_urlsafe(16)
    request.session[_session_redirect_uri_key(provider, state)] = validated_redirect_uri
    # 当前端通过 Vite proxy 转发时，request.url_for 会使用前端端口生成回调 URL，
    # 导致与飞书配置的 redirect_uri 不匹配。优先使用环境变量指定的后端真实地址。
    callback_base = os.environ.get("OAUTH_CALLBACK_BASE_URL", "").rstrip("/")
    if callback_base:
        backend_callback = f"{callback_base}/api/auth/oauth/{provider}/callback"
    else:
        backend_callback = str(request.url_for("oauth_callback", provider=provider))
    return await client.authorize_redirect(request, backend_callback, state=state)


@router.get("/{provider}/callback", name="oauth_callback")
@router.get("/{provider}/callback/", include_in_schema=False)
async def callback(provider: str, request: Request):
    state = request.query_params.get("state", "")
    redirect_uri = request.session.pop(_session_redirect_uri_key(provider, state), "/")

    try:
        client = _require_client(provider)
        token = await client.authorize_access_token(request)
        userinfo = token.get("userinfo")
        if userinfo is None:
            userinfo_response = await client.userinfo(token=token)
            userinfo = dict(userinfo_response)
        oauth_user = USERINFO_MAPPERS[provider](userinfo)
        user = get_user_db().find_or_create_oauth_user(provider, oauth_user)
        request.session[_SESSION_USER_ID_KEY] = user.id
        jwt_token = create_token(user)
        return RedirectResponse(_build_redirect_url(redirect_uri, token=jwt_token))
    except Exception as exc:
        return RedirectResponse(_build_redirect_url(redirect_uri, error=str(exc)))
