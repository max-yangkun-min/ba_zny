"""Authorization-code flow for browser applications using the NPM SDK."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import re
import json
import logging
import secrets
from html import escape
from urllib.parse import urlencode, urlsplit

from fastapi import APIRouter, HTTPException, Request, status
from fastapi.responses import HTMLResponse, JSONResponse, Response
from blade_auth_client.cookie.policy import clear_refresh_cookie, write_session_cookie
from pydantic import BaseModel, Field

from blade_agent.server.auth import AuthenticatedUser, resolve_display_name
from blade_agent.server.auth_setup import authenticate_request, get_auth, credential_purpose
from blade_agent.server.deps import (
    ensure_user_pat_async,
    get_user_model_pat,
    get_sdk_authorization_store,
    get_user_db,
)
from blade_agent.server.purpose_credentials import seal
from blade_agent.server.service_auth import _load_or_create_key
from blade_agent.server.sdk_authorization import (
    AUTHORIZATION_CODE_KIND,
    ANDROID_CONFIRMATION_KIND,
    ANDROID_CODE_KIND,
    CONFIRMATION_KIND,
    DESKTOP_CONFIRMATION_KIND,
    DESKTOP_CODE_KIND,
)

router = APIRouter(prefix="/api/auth/sdk", tags=["sdk-auth"])
logger = logging.getLogger(__name__)

_MESSAGE_TYPE = "blade-agent:sdk-auth"
_MESSAGE_VERSION = 1
_MAX_ORIGIN_LENGTH = 2048
_MIN_STATE_LENGTH = 16
_MAX_STATE_LENGTH = 512


class SdkTokenRequest(BaseModel):
    android_app: str | None = Field(default=None, max_length=8)
    desktop_app: str | None = Field(default=None, max_length=8)
    callback_uri: str | None = Field(default=None, max_length=128)
    code_verifier: str | None = Field(default=None, max_length=128)
    code: str = Field(min_length=16, max_length=512)
    state: str = Field(min_length=_MIN_STATE_LENGTH, max_length=_MAX_STATE_LENGTH)
    client_origin: str = Field(min_length=1, max_length=_MAX_ORIGIN_LENGTH)


class SdkAuthorizedUser(BaseModel):
    id: str
    username: str
    display_name: str
    avatar_url: str | None


class SdkTokenResponse(BaseModel):
    access_token: str
    token_type: str = "Bearer"
    user: SdkAuthorizedUser


#: opaque origin 标记：file:// 打开的本地 HTML（智能体生成的交付物被用户
#: 双击打开是真实产品场景）没有可声明的 origin，浏览器一律报 "null"。
#: 对它回传 code 只能用 "*" 投递给 opener——风险窗口是授权期间 opener 被
#: 导航走；投递物是一次性、5 分钟、绑定 state 的 code（不是 PAT），且授权
#: 页会明确展示「本地文件页面」由用户裁决，风险可接受。
OPAQUE_CLIENT_ORIGIN = "null"


def _normalize_client_origin(value: str) -> str:
    raw = value.strip()
    if not raw or len(raw) > _MAX_ORIGIN_LENGTH:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "invalid_client_origin")
    if raw == OPAQUE_CLIENT_ORIGIN:
        return OPAQUE_CLIENT_ORIGIN
    try:
        parsed = urlsplit(raw)
        port = parsed.port
    except ValueError as exc:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, "invalid_client_origin"
        ) from exc
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in {"", "/"}
        or parsed.query
        or parsed.fragment
    ):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "invalid_client_origin")

    hostname = parsed.hostname.lower()
    host = f"[{hostname}]" if ":" in hostname else hostname
    default_port = 80 if parsed.scheme == "http" else 443
    port_suffix = f":{port}" if port is not None and port != default_port else ""
    normalized = f"{parsed.scheme}://{host}{port_suffix}"
    if raw.rstrip("/") != normalized:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "invalid_client_origin")
    return normalized


def _validate_state(state: str) -> str:
    if not (_MIN_STATE_LENGTH <= len(state) <= _MAX_STATE_LENGTH):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "invalid_state")
    return state


def _android_challenge(app: str | None, challenge: str | None) -> str:
    if app not in {"ba", "pa"} or not re.fullmatch(
        r"[A-Za-z0-9_-]{43}", challenge or ""
    ):
        raise HTTPException(400, "invalid_android_authorization")
    return challenge or ""


def _bound_state(state: str, app: str | None, challenge: str | None) -> str:
    if app is None:
        if challenge:
            raise HTTPException(400, "unexpected_code_challenge")
        return state
    return json.dumps(
        [state, app, _android_challenge(app, challenge)], separators=(",", ":")
    )


def _desktop_callback(value: str | None) -> str:
    try:
        parsed = urlsplit(value or "")
        port = parsed.port
    except ValueError as exc:
        raise HTTPException(400, "invalid_desktop_callback") from exc
    if value is None or not port or value != f"http://127.0.0.1:{port}/auth/callback":
        raise HTTPException(400, "invalid_desktop_callback")
    return value


def _authorization_binding(
    state: str,
    android_app: str | None,
    challenge: str | None,
    desktop_app: str | None,
    callback_uri: str | None,
) -> str:
    if desktop_app is not None:
        if android_app is not None or desktop_app not in {"ba", "pa"}:
            raise HTTPException(400, "invalid_desktop_authorization")
        return json.dumps(
            [
                state,
                desktop_app,
                _android_challenge(desktop_app, challenge),
                _desktop_callback(callback_uri),
            ],
            separators=(",", ":"),
        )
    if callback_uri is not None:
        raise HTTPException(400, "unexpected_callback_uri")
    return _bound_state(state, android_app, challenge)


def _grant_kind(
    android_app: str | None, desktop_app: str | None, *, confirmation: bool = False
) -> str:
    if desktop_app:
        return DESKTOP_CONFIRMATION_KIND if confirmation else DESKTOP_CODE_KIND
    if android_app:
        return ANDROID_CONFIRMATION_KIND if confirmation else ANDROID_CODE_KIND
    return CONFIRMATION_KIND if confirmation else AUTHORIZATION_CODE_KIND


def _verifier_challenge(verifier: str | None) -> str:
    if verifier is None or not re.fullmatch(r"[A-Za-z0-9._~-]{43,128}", verifier):
        raise HTTPException(400, "invalid_code_verifier")
    return (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
        .decode()
        .rstrip("=")
    )


def _credential_purpose(
    request: Request,
    auth: AuthenticatedUser,
    android_app: str | None,
    desktop_app: str | None,
) -> str:
    purpose = credential_purpose(request, auth, interactive="owner")
    # Only BA native sessions retain interactive proof. SDK/PA grants stay backend.
    if purpose == "owner" and android_app != "ba" and desktop_app != "ba":
        return "backend"
    return purpose


async def _sdk_token_for(auth: AuthenticatedUser) -> str:
    await ensure_user_pat_async(auth.user_id, bearer_token=auth.token)
    token = get_user_model_pat(auth.user_id)
    if token:
        return token
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="pat_unavailable",
    )


def _authorization_payload(
    *, state: str, status_value: str, code: str | None = None, error: str | None = None
) -> dict[str, object]:
    payload: dict[str, object] = {
        "type": _MESSAGE_TYPE,
        "version": _MESSAGE_VERSION,
        "status": status_value,
        "state": state,
    }
    if code:
        payload["code"] = code
    if error:
        payload["error"] = error
    return payload


async def _current_auth_or_login_redirect(
    request: Request,
) -> AuthenticatedUser | HTMLResponse:
    try:
        return await authenticate_request(request, allow_query_token=False)
    except HTTPException as exc:
        if exc.status_code != status.HTTP_401_UNAUTHORIZED:
            raise
        return _login_redirect_page()


def _html_response(content: str, *, nonce: str) -> HTMLResponse:
    response = HTMLResponse(content)
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Content-Security-Policy"] = (
        "default-src 'none'; style-src 'unsafe-inline'; "
        f"script-src 'nonce-{nonce}'; connect-src 'self'; form-action 'self'; "
        "base-uri 'none'; frame-ancestors 'none'"
    )
    return response


def _login_redirect_page() -> HTMLResponse:
    nonce = secrets.token_urlsafe(18)
    return _html_response(
        f"""<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>正在前往登录</title></head>
<body>
  <p>正在前往 Blade Agent 登录页面…</p>
  <a id="continue-login" href="../login">继续登录</a>
  <script nonce="{nonce}">
    (() => {{
    const loginUrl = new URL("../login", window.location.href);
    loginUrl.searchParams.set("next", window.location.href);
    document.getElementById("continue-login").href = loginUrl.toString();
    window.location.replace(loginUrl.toString());
    }})();
  </script>
</body>
</html>""",
        nonce=nonce,
    )


def _authorization_page(
    *,
    client_origin: str,
    state: str,
    confirmation_token: str,
    user_label: str,
    android_app: str | None = None,
    desktop_app: str | None = None,
    callback_uri: str | None = None,
    code_challenge: str | None = None,
) -> HTMLResponse:
    nonce = secrets.token_urlsafe(18)
    request_label = (
        ("Blade Agent 桌面版" if desktop_app == "ba" else "个人助手桌面版")
        if desktop_app
        else (
            ("Blade Agent 安卓版" if android_app == "ba" else "个人助手安卓版")
            if android_app
            else "此页面"
        )
    )
    native_fields = (
        (
            f'<input type="hidden" name="android_app" value="{escape(android_app)}" />'
            f'<input type="hidden" name="code_challenge" value="{escape(code_challenge or "")}" />'
        )
        if android_app
        else ""
    )
    if desktop_app:
        native_fields = (
            f'<input type="hidden" name="desktop_app" value="{escape(desktop_app)}" />'
            f'<input type="hidden" name="callback_uri" value="{escape(callback_uri or "")}" />'
            f'<input type="hidden" name="code_challenge" value="{escape(code_challenge or "")}" />'
        )
    return _html_response(
        f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>连接 Blade Agent</title>
  <style>
    :root {{ color-scheme: light; --ink:#172033; --muted:#667085; --line:#dce3ef; --brand:#4f46e5; }}
    * {{ box-sizing:border-box; }}
    body {{ margin:0; min-height:100vh; display:grid; place-items:center; padding:20px;
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; color:var(--ink);
      background:linear-gradient(160deg,#eef4ff,#f8fafc 55%,#eef2f7); }}
    main {{ width:min(560px,100%); padding:30px; border:1px solid var(--line); border-radius:18px;
      background:#fff; box-shadow:0 24px 70px rgba(23,32,51,.16); }}
    .brand {{ color:var(--brand); font-size:14px; font-weight:750; }}
    h1 {{ margin:14px 0 8px; font-size:25px; line-height:1.3; }}
    p {{ color:var(--muted); line-height:1.65; }}
    .account,.origin {{ margin:16px 0; padding:13px 15px; border:1px solid var(--line);
      border-radius:12px; background:#f7f9fc; overflow-wrap:anywhere; }}
    .label {{ display:block; margin-bottom:5px; color:var(--muted); font-size:12px; }}
    ul {{ padding-left:22px; color:var(--muted); line-height:1.7; }}
    .actions {{ display:flex; gap:12px; margin-top:24px; }}
    button {{ flex:1; min-height:46px; border:1px solid var(--line); border-radius:12px;
      background:#fff; color:var(--ink); font:inherit; font-weight:650; cursor:pointer; }}
    button.primary {{ border-color:var(--brand); background:var(--brand); color:#fff; }}
    button:focus-visible {{ outline:3px solid rgba(79,70,229,.25); outline-offset:2px; }}
  </style>
</head>
<body>
  <main>
    <div class="brand">Blade Agent</div>
    <h1>允许{request_label}连接 Blade Agent？</h1>
    <p>授权后，该页面可以代表你的账号使用 Blade Agent。请确认页面来源无误。</p>
    <div class="account"><span class="label">当前账号</span>{escape(user_label)}</div>
    <div class="origin"><span class="label">申请连接的页面</span>{escape("本地文件页面（从本机直接打开的 HTML）" if client_origin == OPAQUE_CLIENT_ORIGIN else client_origin)}</div>
    <ul>
      <li>创建和继续 Blade Agent 会话</li>
      <li>访问该账号可用的文件、技能和应用能力</li>
      <li>页面会在本地保存连接凭据，直到你主动断开</li>
    </ul>
    <form method="post">
      {native_fields}
      <input type="hidden" name="confirmation_token" value="{escape(confirmation_token)}" />
      <input type="hidden" name="client_origin" value="{escape(client_origin)}" />
      <input type="hidden" name="state" value="{escape(state)}" />
      <div class="actions">
        <button name="decision" value="deny" type="submit">取消</button>
        <button class="primary" name="decision" value="allow" type="submit">允许并连接</button>
      </div>
    </form>
  </main>
  <script nonce="{nonce}">
    document.querySelector(".primary").focus();
  </script>
</body>
</html>""",
        nonce=nonce,
    )


_ERROR_HINTS = {
    "pat_unavailable": "没能为你准备访问凭据。请退出后重新登录 Blade 再试一次；若仍然失败，请联系管理员。",
}


def _completion_page(
    *,
    client_origin: str,
    state: str,
    status_value: str,
    code: str | None = None,
    error: str | None = None,
    android_app: str | None = None,
    desktop_app: str | None = None,
    callback_uri: str | None = None,
) -> HTMLResponse:
    nonce = secrets.token_urlsafe(18)
    payload = _authorization_payload(
        state=state, status_value=status_value, code=code, error=error
    )
    payload_json = json.dumps(payload, ensure_ascii=True).replace("<", "\\u003c")
    target_origin = "*" if client_origin == OPAQUE_CLIENT_ORIGIN else client_origin
    origin_json = json.dumps(target_origin, ensure_ascii=True).replace("<", "\\u003c")
    title = {
        "success": "连接成功",
        "denied": "已取消连接",
    }.get(status_value, "连接未完成")
    hint = {
        "success": "此窗口将自动关闭。",
        "denied": "你可以关闭此窗口并返回原页面。",
    }.get(status_value, _ERROR_HINTS.get(error or "", "请返回原页面查看原因并重试。"))
    if desktop_app:
        callback = _desktop_callback(callback_uri) + "?" + urlencode(payload)
        callback_json = json.dumps(callback).replace("<", "\\u003c")
        return _html_response(
            f'<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
            f"<title>{title}</title><h1>{title}</h1><p>请返回客户端。</p>"
            f'<a href="{escape(callback, quote=True)}">返回客户端</a>'
            f'<script nonce="{nonce}">window.location.replace({callback_json});</script></html>',
            nonce=nonce,
        )
    if android_app:
        callback = f"https://dl.bladeai.com.cn/auth/{android_app}/android#" + urlencode(
            payload
        )
        app_id = (
            "cn.com.bladeai.agent"
            if android_app == "ba"
            else "cn.com.bladeai.personalagent"
        )
        # Jelly redirects package-pinned intents to the store when package visibility hides the app.
        private_callback = f"{app_id}://oauth/callback?{urlencode(payload)}"
        return _html_response(
            f'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            f'<title>{title}</title><h1>{title}</h1><p>请返回 App 完成登录。</p><a href="{escape(private_callback, quote=True)}">返回 {"Blade Agent" if android_app == "ba" else "个人助手"}</a><p><a href="{escape(callback, quote=True)}">无法打开？使用应用链接</a></p></html>',
            nonce=nonce,
        )
    auto_close = (
        "window.setTimeout(() => window.close(), 350);"
        if status_value != "error"
        else ""
    )
    return _html_response(
        f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{title}</title>
  <style>
    body {{ min-height:100vh; margin:0; display:grid; place-items:center; font-family:-apple-system,
      BlinkMacSystemFont,"Segoe UI",sans-serif; color:#172033; background:#f3f6fb; }}
    main {{ width:min(440px,calc(100% - 32px)); padding:32px; text-align:center; border:1px solid #dce3ef;
      border-radius:18px; background:#fff; box-shadow:0 20px 60px rgba(23,32,51,.14); }}
    h1 {{ margin:0 0 10px; font-size:24px; }} p {{ margin:0; color:#667085; line-height:1.6; }}
  </style>
</head>
<body>
  <main><h1>{title}</h1><p>{hint}</p></main>
  <script nonce="{nonce}">
    if (window.opener) {{ window.opener.postMessage({payload_json}, {origin_json}); }}
    {auto_close}
  </script>
</body>
</html>""",
        nonce=nonce,
    )


@router.get("/authorize", response_model=None)
async def authorize_sdk(
    request: Request,
    client_origin: str,
    state: str,
    android_app: str | None = None,
    desktop_app: str | None = None,
    callback_uri: str | None = None,
    code_challenge: str | None = None,
) -> Response:
    normalized_origin = _normalize_client_origin(client_origin)
    checked_state = _validate_state(state)
    binding = _authorization_binding(
        checked_state, android_app, code_challenge, desktop_app, callback_uri
    )
    auth_or_redirect = await _current_auth_or_login_redirect(request)
    if isinstance(auth_or_redirect, HTMLResponse):
        return auth_or_redirect

    confirmation_token = await asyncio.to_thread(
        lambda: get_sdk_authorization_store().create(
            kind=_credential_purpose(request, auth_or_redirect, android_app, desktop_app) + ":" + _grant_kind(android_app, desktop_app, confirmation=True),
            user_id=auth_or_redirect.user_id,
            client_origin=normalized_origin,
            state=binding,
        )
    )
    return _authorization_page(
        client_origin=normalized_origin,
        state=checked_state,
        confirmation_token=confirmation_token,
        android_app=android_app,
        desktop_app=desktop_app,
        callback_uri=callback_uri,
        code_challenge=code_challenge,
        user_label=resolve_display_name(auth_or_redirect, auth_or_redirect.claims),
    )


@router.post("/authorize", response_model=None)
async def confirm_sdk_authorization(request: Request) -> Response:
    form = await request.form()
    confirmation_token = str(form.get("confirmation_token") or "")
    decision = str(form.get("decision") or "")
    client_origin = _normalize_client_origin(str(form.get("client_origin") or ""))
    state_value = _validate_state(str(form.get("state") or ""))
    android_app = str(form.get("android_app") or "") or None
    challenge = str(form.get("code_challenge") or "") or None
    desktop_app = str(form.get("desktop_app") or "") or None
    callback_uri = str(form.get("callback_uri") or "") or None
    binding = _authorization_binding(
        state_value, android_app, challenge, desktop_app, callback_uri
    )
    try:
        auth = await authenticate_request(request, allow_query_token=False)
    except HTTPException as exc:
        error = (
            "authentication_expired"
            if exc.status_code == status.HTTP_401_UNAUTHORIZED
            else "authorization_unavailable"
        )
        return _completion_page(
            android_app=android_app,
            desktop_app=desktop_app,
            callback_uri=callback_uri,
            client_origin=client_origin,
            state=state_value,
            status_value="error",
            error=error,
        )
    confirmation = await asyncio.to_thread(
        lambda: get_sdk_authorization_store().consume(
            confirmation_token,
            kind=_credential_purpose(request, auth, android_app, desktop_app) + ":" + _grant_kind(android_app, desktop_app, confirmation=True),
            client_origin=client_origin,
            state=binding,
            user_id=auth.user_id,
        )
    )
    if confirmation is None:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, "invalid_or_expired_confirmation"
        )

    if decision != "allow":
        logger.info(
            "sdk authorization denied user=%s origin=%s", auth.user_id, client_origin
        )
        return _completion_page(
            android_app=android_app,
            desktop_app=desktop_app,
            callback_uri=callback_uri,
            client_origin=client_origin,
            state=state_value,
            status_value="denied",
            error="authorization_denied",
        )

    try:
        await _sdk_token_for(auth)
    except HTTPException:
        logger.warning(
            "sdk authorization could not prepare PAT user=%s origin=%s",
            auth.user_id,
            client_origin,
        )
        return _completion_page(
            android_app=android_app,
            desktop_app=desktop_app,
            callback_uri=callback_uri,
            client_origin=client_origin,
            state=state_value,
            status_value="error",
            error="pat_unavailable",
        )
    code = await asyncio.to_thread(
        lambda: get_sdk_authorization_store().create(
            kind=_credential_purpose(request, auth, android_app, desktop_app) + ":" + _grant_kind(android_app, desktop_app),
            user_id=auth.user_id,
            client_origin=client_origin,
            state=binding,
        )
    )
    logger.info(
        "sdk authorization approved user=%s origin=%s", auth.user_id, client_origin
    )
    return _completion_page(
        android_app=android_app,
        desktop_app=desktop_app,
        callback_uri=callback_uri,
        client_origin=client_origin,
        state=state_value,
        status_value="success",
        code=code,
    )


@router.post("/token", response_model=SdkTokenResponse)
def exchange_sdk_token(request: Request, body: SdkTokenRequest) -> SdkTokenResponse:
    return _exchange_sdk_token(request, body)


def _exchange_sdk_token(
    request: Request, body: SdkTokenRequest, *, native: bool = False,
) -> SdkTokenResponse:
    client_origin = _normalize_client_origin(body.client_origin)
    request_origin = request.headers.get("origin")
    if request_origin is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "missing_request_origin")
    if _normalize_client_origin(request_origin) != client_origin:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "request_origin_mismatch")
    state_value = _validate_state(body.state)
    if body.code_verifier and body.android_app is None and body.desktop_app is None:
        raise HTTPException(400, "unexpected_code_verifier")
    challenge = (
        _verifier_challenge(body.code_verifier)
        if body.android_app or body.desktop_app
        else None
    )
    binding = _authorization_binding(
        state_value, body.android_app, challenge, body.desktop_app, body.callback_uri
    )
    consumed = None
    purposes = ("owner", "backend", "runtime") if native else ("backend", "runtime")
    for purpose in purposes:
        consumed = get_sdk_authorization_store().consume(
            body.code, kind=purpose + ":" + _grant_kind(body.android_app, body.desktop_app),
            client_origin=client_origin, state=binding,
        )
        if consumed is not None:
            break
    if consumed is None:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, "invalid_or_expired_authorization"
        )

    user = get_user_db().get_by_id(consumed.user_id)
    token = get_user_model_pat(consumed.user_id)
    if user is None or not token:
        logger.warning(
            "sdk token exchange lost user or PAT user=%s origin=%s",
            consumed.user_id,
            client_origin,
        )
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "pat_unavailable")
    return SdkTokenResponse(
        access_token=seal(_load_or_create_key(), purpose, token),
        user=SdkAuthorizedUser(
            id=user.id,
            username=user.username,
            display_name=resolve_display_name(user),
            avatar_url=user.avatar_url,
        ),
    )


@router.post("/android-session", response_model=None)
def establish_android_session(request: Request, body: SdkTokenRequest) -> Response:
    if (
        body.android_app != "ba"
        or body.desktop_app is not None
        or not body.code_verifier
    ):
        raise HTTPException(400, "invalid_android_authorization")
    return _establish_native_session(request, body)


@router.post("/desktop-session", response_model=None)
def establish_desktop_session(request: Request, body: SdkTokenRequest) -> Response:
    if (
        body.desktop_app != "ba"
        or body.android_app is not None
        or not body.code_verifier
    ):
        raise HTTPException(400, "invalid_desktop_authorization")
    return _establish_native_session(request, body)


def _establish_native_session(request: Request, body: SdkTokenRequest) -> Response:
    server_origin = _normalize_client_origin(str(request.base_url).rstrip("/"))
    if (
        body.client_origin != server_origin
        or request.headers.get("origin") != server_origin
    ):
        raise HTTPException(403, "native_session_origin_mismatch")
    grant = _exchange_sdk_token(request, body, native=True)
    response = JSONResponse({"ok": True})
    response.headers["Cache-Control"] = "no-store"
    write_session_cookie(
        response, grant.access_token, get_auth().config, max_age=30 * 86400
    )
    clear_refresh_cookie(response, get_auth().config)
    return response
