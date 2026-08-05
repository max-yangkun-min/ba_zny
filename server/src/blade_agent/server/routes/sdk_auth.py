"""Authorization-code flow for browser applications using the NPM SDK."""

from __future__ import annotations

import json
import logging
import secrets
from html import escape
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request, status
from fastapi.responses import HTMLResponse, JSONResponse, Response
from pydantic import BaseModel, Field

from blade_agent.host.db import get_host_id
from blade_agent.server.api_keys import KEY_V3_PREFIX
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.auth_setup import authenticate_request
from blade_agent.server.deps import (
    ensure_user_pat,
    get_agent_board_store,
    get_api_key_store,
    get_sdk_authorization_store,
    get_session_access_host_store,
    get_user_db,
)
from blade_agent.server.sdk_authorization import (
    AUTHORIZATION_CODE_KIND,
    CONFIRMATION_KIND,
)

router = APIRouter(prefix="/api/auth/sdk", tags=["sdk-auth"])
logger = logging.getLogger(__name__)

_MESSAGE_TYPE = "blade-agent:sdk-auth"
_MESSAGE_VERSION = 1
_MAX_ORIGIN_LENGTH = 2048
_MIN_STATE_LENGTH = 16
_MAX_STATE_LENGTH = 512
_SANDBOX_AUTH_STORAGE_KEY = "blade-sandbox-auth-token"
_SANDBOX_AUTO_AUTHORIZE_HEADER = "x-blade-sandbox-auto-authorize"


class SdkTokenRequest(BaseModel):
    code: str = Field(min_length=16, max_length=512)
    state: str = Field(min_length=_MIN_STATE_LENGTH, max_length=_MAX_STATE_LENGTH)
    client_origin: str = Field(min_length=1, max_length=_MAX_ORIGIN_LENGTH)


class SdkAutoAuthorizeRequest(BaseModel):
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


def _display_name(auth: AuthenticatedUser) -> str:
    claims = auth.claims or {}
    value = claims.get("name") or claims.get("preferred_username") or auth.username
    return str(value or auth.username)


def _sdk_token_for(auth: AuthenticatedUser) -> str:
    ensure_user_pat(auth.user_id, bearer_token=auth.token)
    token = get_api_key_store().first_active_v3_plaintext(auth.user_id)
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


def _request_uses_v3_pat(request: Request, auth: AuthenticatedUser) -> bool:
    api_key_user = getattr(request.state, "api_key_user", None)
    api_key_token = getattr(request.state, "api_key_token", "")
    authorization = request.headers.get("authorization", "")
    scheme, separator, bearer = authorization.partition(" ")
    return bool(
        api_key_user is not None
        and api_key_user.id == auth.user_id
        and isinstance(api_key_token, str)
        and api_key_token.startswith(KEY_V3_PREFIX)
        and separator
        and scheme.lower() == "bearer"
        and bearer == api_key_token
    )


def _lease_session_ids(scope_kind: str, scope_id: str, user_id: str) -> list[str]:
    store = get_agent_board_store()
    if scope_kind == "session":
        return [scope_id]
    if scope_kind != "project":
        return []
    try:
        project_id = int(scope_id)
    except ValueError:
        return []
    if store.get_for_user(project_id, user_id) is None:
        return []
    return [item.session_id for item in store.list_sessions(project_id)]


def _hostname_for_comparison(hostname: str) -> str:
    """Compare stored and URL hosts independent of IPv6 literal brackets."""
    normalized = hostname.lower()
    if normalized.startswith("[") and normalized.endswith("]"):
        return normalized[1:-1]
    return normalized


def _is_registered_sandbox_preview_origin(*, user_id: str, client_origin: str) -> bool:
    """Bind silent SDK authorization to a currently registered user preview."""
    if client_origin == OPAQUE_CLIENT_ORIGIN:
        return False
    parsed = urlsplit(client_origin)
    try:
        port = parsed.port
    except ValueError:
        return False
    if port is None or port <= 1023 or parsed.hostname is None:
        return False

    hostname = _hostname_for_comparison(parsed.hostname)
    leases = get_agent_board_store().list_port_leases(
        host_id=get_host_id(), runtime_user_id=user_id
    )
    access_hosts = get_session_access_host_store()
    for lease in leases:
        if lease.host_port != port or lease.preview_path is None:
            continue
        for session_id in _lease_session_ids(lease.scope_kind, lease.scope_id, user_id):
            access_host = access_hosts.get(session_id)
            if access_host is None:
                continue
            if (
                access_host.scheme == parsed.scheme
                and _hostname_for_comparison(access_host.host) == hostname
            ):
                return True
    return False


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
    storage_key_json = json.dumps(_SANDBOX_AUTH_STORAGE_KEY)
    return _html_response(
        f"""<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>正在前往登录</title></head>
<body>
  <p>正在前往 Blade Agent 登录页面…</p>
  <a id="continue-login" href="../login">继续登录</a>
  <script nonce="{nonce}">
    (() => {{
    const pageNonce = document.currentScript.nonce;
    const continueToLogin = () => {{
      const loginUrl = new URL("../login", window.location.href);
      loginUrl.searchParams.set("next", window.location.href);
      document.getElementById("continue-login").href = loginUrl.toString();
      window.location.replace(loginUrl.toString());
    }};
    const replaceDocument = (html) => {{
      const rewritten = html.replace(/nonce="[^"]*"/g, `nonce="${{pageNonce}}"`);
      document.open();
      document.write(rewritten);
      document.close();
    }};
    let sandboxToken = "";
    try {{ sandboxToken = window.localStorage.getItem({storage_key_json}) || ""; }} catch {{}}
    if (!sandboxToken) {{
      continueToLogin();
    }} else {{
      const authorizeUrl = new URL(window.location.href);
      const clientOrigin = authorizeUrl.searchParams.get("client_origin") || "";
      const state = authorizeUrl.searchParams.get("state") || "";
      const autoUrl = new URL(`${{authorizeUrl.pathname}}/auto`, authorizeUrl);
      const showManualAuthorization = () => fetch(authorizeUrl, {{
        credentials: "omit",
        headers: {{ Authorization: `Bearer ${{sandboxToken}}` }},
      }})
        .then((response) => {{
          if (!response.ok) throw new Error(`HTTP ${{response.status}}`);
          return response.text();
        }})
        .then(replaceDocument)
        .catch(() => {{
          try {{ window.localStorage.removeItem({storage_key_json}); }} catch {{}}
          continueToLogin();
        }});
      fetch(autoUrl, {{
        method: "POST",
        credentials: "omit",
        headers: {{
          Authorization: `Bearer ${{sandboxToken}}`,
          "Content-Type": "application/json",
          "X-Blade-Sandbox-Auto-Authorize": "1",
        }},
        body: JSON.stringify({{ client_origin: clientOrigin, state }}),
      }})
        .then((response) => {{
          if (!response.ok) throw new Error(`HTTP ${{response.status}}`);
          return response.json();
        }})
        .then((payload) => {{
          if (window.opener) window.opener.postMessage(payload, clientOrigin);
          window.setTimeout(() => window.close(), 350);
        }})
        .catch(showManualAuthorization);
    }}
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
) -> HTMLResponse:
    nonce = secrets.token_urlsafe(18)
    storage_key_json = json.dumps(_SANDBOX_AUTH_STORAGE_KEY)
    client_origin_json = json.dumps(client_origin, ensure_ascii=True).replace(
        "<", "\\u003c"
    )
    state_json = json.dumps(state, ensure_ascii=True).replace("<", "\\u003c")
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
    <h1>允许此页面连接 Blade Agent？</h1>
    <p>授权后，该页面可以代表你的账号使用 Blade Agent。请确认页面来源无误。</p>
    <div class="account"><span class="label">当前账号</span>{escape(user_label)}</div>
    <div class="origin"><span class="label">申请连接的页面</span>{escape("本地文件页面（从本机直接打开的 HTML）" if client_origin == OPAQUE_CLIENT_ORIGIN else client_origin)}</div>
    <ul>
      <li>创建和继续 Blade Agent 会话</li>
      <li>访问该账号可用的文件、技能和应用能力</li>
      <li>页面会在本地保存连接凭据，直到你主动断开</li>
    </ul>
    <form method="post">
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
    (() => {{
    const pageNonce = document.currentScript.nonce;
    const replaceDocument = (html) => {{
      const rewritten = html.replace(/nonce="[^"]*"/g, `nonce="${{pageNonce}}"`);
      document.open();
      document.write(rewritten);
      document.close();
    }};
    document.querySelector(".primary").focus();
    const form = document.querySelector("form");
    let sandboxToken = "";
    try {{ sandboxToken = window.localStorage.getItem({storage_key_json}) || ""; }} catch {{}}
    if (sandboxToken) {{
      form.addEventListener("submit", async (event) => {{
        event.preventDefault();
        const submitter = event.submitter;
        const body = new FormData(form);
        if (submitter?.name) body.set(submitter.name, submitter.value);
        try {{
          const response = await fetch(window.location.href, {{
            method: "POST",
            credentials: "omit",
            headers: {{ Authorization: `Bearer ${{sandboxToken}}` }},
            body,
          }});
          if (!response.ok) {{
            if (response.status === 401) {{
              try {{ window.localStorage.removeItem({storage_key_json}); }} catch {{}}
            }}
            throw new Error(`HTTP ${{response.status}}`);
          }}
          replaceDocument(await response.text());
        }} catch {{
          window.location.reload();
        }}
      }});
      const clientOrigin = {client_origin_json};
      const state = {state_json};
      const autoUrl = new URL(`${{window.location.pathname}}/auto`, window.location.href);
      fetch(autoUrl, {{
        method: "POST",
        credentials: "omit",
        headers: {{
          Authorization: `Bearer ${{sandboxToken}}`,
          "Content-Type": "application/json",
          "X-Blade-Sandbox-Auto-Authorize": "1",
        }},
        body: JSON.stringify({{ client_origin: clientOrigin, state }}),
      }})
        .then((response) => {{
          if (!response.ok) throw new Error(`HTTP ${{response.status}}`);
          return response.json();
        }})
        .then((payload) => {{
          if (window.opener) window.opener.postMessage(payload, clientOrigin);
          window.setTimeout(() => window.close(), 350);
        }})
        .catch(() => {{}});
    }}
    }})();
  </script>
</body>
</html>""",
        nonce=nonce,
    )


def _completion_page(
    *,
    client_origin: str,
    state: str,
    status_value: str,
    code: str | None = None,
    error: str | None = None,
) -> HTMLResponse:
    nonce = secrets.token_urlsafe(18)
    payload = _authorization_payload(
        state=state, status_value=status_value, code=code, error=error
    )
    payload_json = json.dumps(payload, ensure_ascii=True).replace("<", "\\u003c")
    # opaque origin（file:// 本地页面）无法定向投递，只能 "*" 发给 opener；
    # 投递物是一次性 code 而非 PAT，风险评估见 OPAQUE_CLIENT_ORIGIN 注释
    target_origin = "*" if client_origin == OPAQUE_CLIENT_ORIGIN else client_origin
    origin_json = json.dumps(target_origin, ensure_ascii=True).replace("<", "\\u003c")
    title = {
        "success": "连接成功",
        "denied": "已取消连接",
    }.get(status_value, "连接未完成")
    hint = {
        "success": "此窗口将自动关闭。",
        "denied": "你可以关闭此窗口并返回原页面。",
    }.get(status_value, "请返回原页面查看原因并重试。")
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
    window.setTimeout(() => window.close(), 350);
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
) -> Response:
    normalized_origin = _normalize_client_origin(client_origin)
    checked_state = _validate_state(state)
    auth_or_redirect = await _current_auth_or_login_redirect(request)
    if isinstance(auth_or_redirect, HTMLResponse):
        return auth_or_redirect

    confirmation_token = get_sdk_authorization_store().create(
        kind=CONFIRMATION_KIND,
        user_id=auth_or_redirect.user_id,
        client_origin=normalized_origin,
        state=checked_state,
    )
    return _authorization_page(
        client_origin=normalized_origin,
        state=checked_state,
        confirmation_token=confirmation_token,
        user_label=_display_name(auth_or_redirect),
    )


@router.post("/authorize/auto", response_model=None)
async def auto_authorize_sdk(
    request: Request, body: SdkAutoAuthorizeRequest
) -> JSONResponse:
    normalized_origin = _normalize_client_origin(body.client_origin)
    checked_state = _validate_state(body.state)
    auth = await authenticate_request(request, allow_query_token=False)
    if (
        request.headers.get(_SANDBOX_AUTO_AUTHORIZE_HEADER) != "1"
        or not _request_uses_v3_pat(request, auth)
        or not _is_registered_sandbox_preview_origin(
            user_id=auth.user_id, client_origin=normalized_origin
        )
    ):
        raise HTTPException(
            status.HTTP_403_FORBIDDEN, "sandbox_auto_authorization_not_allowed"
        )
    _sdk_token_for(auth)
    code = get_sdk_authorization_store().create(
        kind=AUTHORIZATION_CODE_KIND,
        user_id=auth.user_id,
        client_origin=normalized_origin,
        state=checked_state,
    )
    logger.info(
        "sdk sandbox authorization approved user=%s origin=%s",
        auth.user_id,
        normalized_origin,
    )
    return JSONResponse(
        _authorization_payload(state=checked_state, status_value="success", code=code),
        headers={"Cache-Control": "no-store", "Pragma": "no-cache"},
    )


@router.post("/authorize", response_model=None)
async def confirm_sdk_authorization(request: Request) -> Response:
    form = await request.form()
    confirmation_token = str(form.get("confirmation_token") or "")
    decision = str(form.get("decision") or "")
    client_origin = _normalize_client_origin(str(form.get("client_origin") or ""))
    state_value = _validate_state(str(form.get("state") or ""))
    try:
        auth = await authenticate_request(request, allow_query_token=False)
    except HTTPException as exc:
        error = (
            "authentication_expired"
            if exc.status_code == status.HTTP_401_UNAUTHORIZED
            else "authorization_unavailable"
        )
        return _completion_page(
            client_origin=client_origin,
            state=state_value,
            status_value="error",
            error=error,
        )
    confirmation = get_sdk_authorization_store().consume(
        confirmation_token,
        kind=CONFIRMATION_KIND,
        client_origin=client_origin,
        state=state_value,
        user_id=auth.user_id,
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
            client_origin=client_origin,
            state=state_value,
            status_value="denied",
            error="authorization_denied",
        )

    try:
        _sdk_token_for(auth)
    except HTTPException:
        logger.warning(
            "sdk authorization could not prepare PAT user=%s origin=%s",
            auth.user_id,
            client_origin,
        )
        return _completion_page(
            client_origin=client_origin,
            state=state_value,
            status_value="error",
            error="pat_unavailable",
        )
    code = get_sdk_authorization_store().create(
        kind=AUTHORIZATION_CODE_KIND,
        user_id=auth.user_id,
        client_origin=client_origin,
        state=state_value,
    )
    logger.info(
        "sdk authorization approved user=%s origin=%s", auth.user_id, client_origin
    )
    return _completion_page(
        client_origin=client_origin,
        state=state_value,
        status_value="success",
        code=code,
    )


@router.post("/token", response_model=SdkTokenResponse)
def exchange_sdk_token(request: Request, body: SdkTokenRequest) -> SdkTokenResponse:
    client_origin = _normalize_client_origin(body.client_origin)
    request_origin = request.headers.get("origin")
    if request_origin is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "missing_request_origin")
    if _normalize_client_origin(request_origin) != client_origin:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "request_origin_mismatch")
    state_value = _validate_state(body.state)
    consumed = get_sdk_authorization_store().consume(
        body.code,
        kind=AUTHORIZATION_CODE_KIND,
        client_origin=client_origin,
        state=state_value,
    )
    if consumed is None:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, "invalid_or_expired_authorization"
        )

    user = get_user_db().get_by_id(consumed.user_id)
    token = get_api_key_store().first_active_v3_plaintext(consumed.user_id)
    if user is None or not token:
        logger.warning(
            "sdk token exchange lost user or PAT user=%s origin=%s",
            consumed.user_id,
            client_origin,
        )
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "pat_unavailable")
    return SdkTokenResponse(
        access_token=token,
        user=SdkAuthorizedUser(
            id=user.id,
            username=user.username,
            display_name=user.username,
            avatar_url=user.avatar_url,
        ),
    )
