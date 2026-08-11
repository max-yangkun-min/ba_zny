"""Browser extension authorization endpoints."""

from __future__ import annotations

import os
import secrets
import time
from html import escape
from typing import Any, cast
from urllib.parse import urlencode

from fastapi import APIRouter, HTTPException, Query, Request, status
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response

from blade_agent.server.api_key_middleware import resolve_api_key_user
from blade_agent.server.auth import AuthenticatedUser, User
from blade_agent.server.auth_setup import authenticate_request
from blade_agent.server.deps import (
    ensure_user_pat_async,
    get_api_key_store,
    get_user_db,
    get_user_model_pat,
)

router = APIRouter(prefix="/api/auth/extension", tags=["extension-auth"])

EXTENSION_TOKEN_EXPIRES_IN_SECONDS = 30 * 24 * 60 * 60
AUTHORIZATION_CODE_TTL_SECONDS = 5 * 60
AUTHORIZATION_CONFIRMATION_TTL_SECONDS = 5 * 60
DEFAULT_EXTENSION_CLIENT_ID = "blade-browser-extension"
DEFAULT_EXTENSION_ID = "aefdpgacpebhgpiblmojjimekgfhajdg"
DEFAULT_EXTENSION_REDIRECT_URI = f"https://{DEFAULT_EXTENSION_ID}.chromiumapp.org/ba"

_authorization_codes: dict[str, tuple[float, dict[str, Any]]] = {}
_authorization_confirmations: dict[str, tuple[float, dict[str, Any]]] = {}


def _display_name(auth: AuthenticatedUser) -> str:
    claims = auth.claims or {}
    value = claims.get("name") or claims.get("preferred_username") or auth.username
    return str(value or auth.username)


def _user_payload(auth: AuthenticatedUser) -> dict[str, Any]:
    return {
        "id": auth.user_id,
        "username": auth.username,
        "display_name": _display_name(auth),
        "avatar_url": auth.avatar_url,
    }


async def _extension_token_for(auth: AuthenticatedUser) -> str:
    await ensure_user_pat_async(auth.user_id, bearer_token=auth.token)
    token = get_user_model_pat(auth.user_id)
    if token:
        return token
    if auth.token:
        return auth.token
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Extension token is not available for this account",
    )


def _configured_client_id() -> str:
    return os.environ.get("BROWSER_EXTENSION_OAUTH_CLIENT_ID", DEFAULT_EXTENSION_CLIENT_ID)


def _configured_redirect_uri() -> str:
    return os.environ.get("BROWSER_EXTENSION_OAUTH_REDIRECT_URI", DEFAULT_EXTENSION_REDIRECT_URI)


def _validate_client(client_id: str | None) -> None:
    if client_id != _configured_client_id():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid extension OAuth client",
        )


def _validate_redirect_uri(redirect_uri: str) -> None:
    configured = [value.strip() for value in _configured_redirect_uri().split(",") if value.strip()]
    if not configured:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Browser extension redirect URI is not configured",
        )
    if redirect_uri not in configured:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid extension redirect URI",
        )
    if not redirect_uri.startswith("https://") or ".chromiumapp.org/" not in redirect_uri:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Unsupported extension redirect URI",
        )


async def _token_response(auth: AuthenticatedUser) -> dict[str, Any]:
    token = await _extension_token_for(auth)
    return {
        "access_token": token,
        "refresh_token": token,
        "expires_in": EXTENSION_TOKEN_EXPIRES_IN_SECONDS,
        "token_type": "Bearer",
        "user": _user_payload(auth),
    }


async def _extension_auth_from_bearer(request: Request) -> AuthenticatedUser:
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Extension bearer token is required",
        )
    resolved = await resolve_api_key_user(
        token,
        store=get_api_key_store(),
        user_db=get_user_db(),
    )
    if resolved is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid extension bearer token",
        )
    user = cast(User, resolved[0])
    return AuthenticatedUser(
        user_id=user.id,
        username=user.username,
        avatar_url=user.avatar_url,
        token=token,
        claims={"sub": user.id, "email": None},
    )


def _consume_code(code: str) -> dict[str, Any] | None:
    now = time.time()
    expired = [key for key, (expires_at, _) in _authorization_codes.items() if expires_at <= now]
    for key in expired:
        _authorization_codes.pop(key, None)
    record = _authorization_codes.pop(code, None)
    if record is None:
        return None
    expires_at, payload = record
    return payload if expires_at > now else None


def _create_confirmation(payload: dict[str, Any]) -> str:
    now = time.time()
    expired = [key for key, (expires_at, _) in _authorization_confirmations.items() if expires_at <= now]
    for key in expired:
        _authorization_confirmations.pop(key, None)
    confirmation_code = secrets.token_urlsafe(32)
    _authorization_confirmations[confirmation_code] = (
        now + AUTHORIZATION_CONFIRMATION_TTL_SECONDS,
        payload,
    )
    return confirmation_code


def _consume_confirmation(confirmation_code: str) -> dict[str, Any] | None:
    now = time.time()
    record = _authorization_confirmations.pop(confirmation_code, None)
    if record is None:
        return None
    expires_at, payload = record
    return payload if expires_at > now else None


def _authorization_confirm_page(
    *,
    request: Request,
    redirect_uri: str,
    client_id: str,
    state: str | None,
    user_label: str,
    confirmation_code: str,
) -> HTMLResponse:
    params = {
        "redirect_uri": redirect_uri,
        "client_id": client_id,
        "approve": "1",
        "confirmation_code": confirmation_code,
    }
    if state:
        params["state"] = state
    allow_url = f"{request.url.path}?{urlencode(params)}"
    return HTMLResponse(
        f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>允许浏览器助手使用 Blade Agent</title>
  <style>
    :root {{
      color-scheme: light;
      --ink: #34322e;
      --muted: #6b6a64;
      --line: #d7d5cc;
      --soft: #efefea;
      --mark: #1f2330;
      --mark-foreground: #ffffff;
      --primary: #1a1a18;
      --primary-hover: #2a2926;
      --primary-foreground: #ffffff;
      --ok: #1a7a30;
      --bg: #f8f7f1;
      --card: #fafafa;
      --shadow: 0 24px 70px rgba(52, 50, 46, 0.14);
    }}
    @media (prefers-color-scheme: dark) {{
      :root {{
        color-scheme: dark;
        --ink: #d9d9d9;
        --muted: #8a8a8a;
        --line: #363636;
        --soft: #242424;
        --mark: #1f2330;
        --mark-foreground: #ffffff;
        --primary: #f2f2f2;
        --primary-hover: #e0e0e0;
        --primary-foreground: #1a1a1a;
        --ok: #66bf6e;
        --bg: #1a1a1a;
        --card: #242424;
        --shadow: 0 24px 60px rgba(0, 0, 0, 0.36);
      }}
    }}
    * {{
      box-sizing: border-box;
    }}
    body {{
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: var(--ink);
      background:
        linear-gradient(180deg, var(--bg) 0%, var(--card) 46%, var(--bg) 100%);
    }}
    main {{
      width: min(520px, calc(100vw - 32px));
      overflow: hidden;
      border: 1px solid var(--line);
      border-radius: 18px;
      background: var(--card);
      box-shadow: var(--shadow);
    }}
    .hero {{
      padding: 28px 28px 22px;
      border-bottom: 1px solid var(--line);
      background: var(--soft);
    }}
    .brand {{
      display: inline-flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 18px;
      font-size: 13px;
      font-weight: 700;
      color: var(--ink);
    }}
    .mark {{
      display: inline-grid;
      width: 28px;
      height: 28px;
      place-items: center;
      border-radius: 8px;
      background: var(--mark);
      color: var(--mark-foreground);
      font-weight: 800;
      letter-spacing: 0;
    }}
    .content {{
      padding: 22px 28px 28px;
    }}
    h1 {{
      margin: 0;
      font-size: 24px;
      line-height: 32px;
      letter-spacing: 0;
    }}
    p {{
      margin: 8px 0 0;
      color: var(--muted);
      line-height: 24px;
    }}
    .account {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin: 0 0 18px;
      padding: 12px 14px;
      border: 1px solid var(--line);
      border-radius: 12px;
      background: var(--soft);
    }}
    .account span {{
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 600;
    }}
    .account small {{
      flex: none;
      color: var(--muted);
    }}
    ul {{
      display: grid;
      gap: 10px;
      margin: 0 0 24px;
      padding: 0;
      list-style: none;
    }}
    li {{
      display: flex;
      gap: 10px;
      color: var(--muted);
      line-height: 22px;
    }}
    li::before {{
      content: "";
      flex: none;
      width: 8px;
      height: 8px;
      margin-top: 7px;
      border-radius: 999px;
      background: var(--ok);
    }}
    li strong {{
      display: block;
      color: var(--ink);
      font-size: 14px;
    }}
    li span {{
      display: block;
      margin-top: 2px;
      font-size: 13px;
    }}
    .note {{
      margin: -8px 0 22px;
      font-size: 12px;
      line-height: 20px;
    }}
    a {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      min-height: 46px;
      padding: 0 18px;
      border-radius: 12px;
      background: var(--primary);
      color: var(--primary-foreground);
      font-weight: 600;
      text-decoration: none;
      box-shadow: 0 10px 24px hsla(43, 7%, 19%, 0.14);
      transition: background 160ms ease, transform 160ms ease, box-shadow 160ms ease;
    }}
    a:hover {{
      background: var(--primary-hover);
      box-shadow: 0 12px 28px hsla(43, 7%, 19%, 0.18);
      transform: translateY(-1px);
    }}
    a:focus-visible {{
      outline: 3px solid hsla(43, 7%, 19%, 0.28);
      outline-offset: 3px;
    }}
    @media (prefers-reduced-motion: reduce) {{
      a {{
        transition: none;
      }}
      a:hover {{
        transform: none;
      }}
    }}
  </style>
</head>
<body>
  <main>
    <section class="hero">
      <div class="brand"><span class="mark">B</span> Blade Agent</div>
      <h1>连接浏览器助手</h1>
      <p>让 Blade Agent 在当前网页帮你阅读、填写和操作。</p>
    </section>
    <section class="content">
      <div class="account">
        <small>当前账号</small>
        <span>{escape(user_label)}</span>
      </div>
      <ul>
        <li><span><strong>阅读当前网页</strong>理解页面内容和你的任务。</span></li>
        <li><span><strong>操作当前网页</strong>点击、输入、跳转；提交或删除前会先问你。</span></li>
        <li><span><strong>保存对话记录</strong>方便稍后回到这项网页任务。</span></li>
      </ul>
      <p class="note">不会读取全部浏览器历史，也不会在未打开助手的网页上自动操作。</p>
      <a href="{escape(allow_url)}">允许并返回插件</a>
    </section>
  </main>
</body>
</html>"""
    )


async def _current_auth_or_login_redirect(request: Request) -> AuthenticatedUser | RedirectResponse:
    try:
        return await authenticate_request(request, allow_query_token=True)
    except HTTPException:
        next_url = str(request.url)
        return RedirectResponse(f"/api/auth/login?{urlencode({'next': next_url})}")


@router.get("/authorize", response_model=None)
async def authorize_extension(
    request: Request,
    redirect_uri: str,
    client_id: str = Query(default=DEFAULT_EXTENSION_CLIENT_ID),
    state: str | None = None,
    approve: str | None = None,
    confirmation_code: str | None = None,
) -> Response:
    _validate_client(client_id)
    _validate_redirect_uri(redirect_uri)
    auth_or_redirect = await _current_auth_or_login_redirect(request)
    if isinstance(auth_or_redirect, RedirectResponse):
        return auth_or_redirect

    auth = auth_or_redirect
    if approve != "1":
        confirmation_code = _create_confirmation(
            {
                "user_id": auth.user_id,
                "redirect_uri": redirect_uri,
                "client_id": client_id,
                "state": state,
            }
        )
        return _authorization_confirm_page(
            request=request,
            redirect_uri=redirect_uri,
            client_id=client_id,
            state=state,
            user_label=_display_name(auth),
            confirmation_code=confirmation_code,
        )

    confirmation = _consume_confirmation(str(confirmation_code or ""))
    if (
        confirmation is None
        or confirmation.get("user_id") != auth.user_id
        or confirmation.get("redirect_uri") != redirect_uri
        or confirmation.get("client_id") != client_id
        or confirmation.get("state") != state
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Authorization confirmation is required",
        )

    code = secrets.token_urlsafe(32)
    _authorization_codes[code] = (
        time.time() + AUTHORIZATION_CODE_TTL_SECONDS,
        await _token_response(auth),
    )
    params = {"code": code}
    if state:
        params["state"] = state
    return RedirectResponse(f"{redirect_uri}?{urlencode(params)}")


@router.post("/token")
async def issue_extension_token(request: Request) -> JSONResponse:
    body = await request.json()
    _validate_client(str(body.get("client_id") or ""))
    code = str(body.get("code") or "")
    payload = _consume_code(code)
    if payload is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid or expired extension authorization code",
        )
    return JSONResponse(payload)


@router.post("/session-token")
async def issue_extension_token_from_session(request: Request) -> JSONResponse:
    auth = await _extension_auth_from_bearer(request)
    return JSONResponse(await _token_response(auth))


@router.post("/refresh")
async def refresh_extension_token(request: Request) -> JSONResponse:
    auth = await _extension_auth_from_bearer(request)
    return JSONResponse(await _token_response(auth))


@router.post("/revoke")
async def revoke_extension_token(request: Request) -> JSONResponse:
    await authenticate_request(request, allow_query_token=True)
    return JSONResponse({"ok": True, "revoked": "local_extension_session"})
