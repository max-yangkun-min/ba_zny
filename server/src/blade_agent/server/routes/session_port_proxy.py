"""Authenticated proxy from public preview hosts to a user's sandbox ports."""

from __future__ import annotations

import asyncio
import html as html_lib
import logging
import os
import time
from secrets import token_urlsafe
from urllib.parse import parse_qsl, quote, urlencode, urlsplit

import httpx
import jwt
import websockets
from blade_auth_client.errors import (
    CasdoorError,
    InvalidTokenError,
    JwksUnavailableError,
    UserProvisionError,
)
from blade_auth_client.fastapi.deps import _build_casdoor_claims
from blade_auth_client.fastapi.urls import build_public_casdoor_base
from blade_auth_client.users.provisioner import call_provision_user
from fastapi import (
    APIRouter,
    HTTPException,
    Request,
    status,
    WebSocket,
    WebSocketDisconnect,
)
from starlette.background import BackgroundTask
from starlette.responses import (
    HTMLResponse,
    RedirectResponse,
    Response,
    StreamingResponse,
)

from blade_agent.host import app_domain
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.auth_setup import authenticate_request, get_auth
from blade_agent.server.deps import (
    get_engine,
    get_publish_service,
    get_sandbox_port_pool,
    get_session_runtime_index,
)
from blade_agent.server.routes.sessions_helpers import _get_owned_session
from blade_agent.server.session_route_proxy import HOP_BY_HOP_HEADERS, _response_headers

logger = logging.getLogger(__name__)

router = APIRouter(tags=["session-port-proxy"])

_PROXY_HOST = os.environ.get("BLADE_SANDBOX_PORT_PROXY_HOST", "127.0.0.1")
_TIMEOUT = httpx.Timeout(connect=5.0, read=None, write=30.0, pool=5.0)
_LIMITS = httpx.Limits(max_connections=512, max_keepalive_connections=128)
_client = httpx.AsyncClient(
    timeout=_TIMEOUT,
    limits=_LIMITS,
    follow_redirects=False,
    trust_env=False,
)
_AUTH_QUERY_KEYS = frozenset({"token"})
_PROXY_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]


async def close_proxy_client() -> None:
    await _client.aclose()


def _is_daemon_session(session_id: str) -> bool:
    try:
        binding = get_session_runtime_index().get(session_id)
    except Exception:
        return False
    return binding is not None and getattr(binding, "runtime_type", "") == "daemon"


def _strip_auth_query(raw_query: str) -> str:
    if not raw_query:
        return ""
    kept = [
        (key, value)
        for key, value in parse_qsl(raw_query, keep_blank_values=True)
        if key not in _AUTH_QUERY_KEYS
    ]
    return urlencode(kept, doseq=True)


def _target_url(port: int, path: str, raw_query: str) -> str:
    target_path = "/" + path.lstrip("/")
    query = _strip_auth_query(raw_query)
    url = f"http://{_PROXY_HOST}:{port}{target_path}"
    if query:
        url = f"{url}?{query}"
    return url


def _require_owned_sandbox_port(
    session_id: str, port: int, auth: AuthenticatedUser
) -> None:
    if not 1 <= port <= 65535:
        raise HTTPException(404, "端口不存在")
    if _is_daemon_session(session_id):
        raise HTTPException(404, "该会话没有沙盒端口")
    session = _get_owned_session(get_engine(), session_id, auth.user_id)
    user_ports = {
        binding.host_port
        for binding in get_sandbox_port_pool().list_user_block(session.user_id)
    }
    if port not in user_ports:
        raise HTTPException(403, "端口不属于当前会话用户的沙盒")


def _port_from_service_url(service_url: str) -> int | None:
    """从已发布应用记录的 ``service_url``(形如 ``http://127.0.0.1:<port>/``)反解宿主端口。
    该地址是发布时写死的 loopback 地址,已发布容器跟 server 同宿主机,直接连这个端口即可。"""
    try:
        parsed = urlsplit(service_url)
    except ValueError:
        return None
    port = parsed.port
    if port is None or not 1 <= port <= 65535:
        return None
    return port


async def _resolve_published_port(label: str) -> int:
    """把对外域名 ``{product_name}-{short_id}.<域名>`` 的最左标签解析成已发布应用的宿主端口。

    只按 short_id 路由——short_id 是最后一个 ``-`` 段(product_name 只是装饰前缀,可含
    连字符/中文转写/为空,都不影响命中)。查不到在线应用或地址不可用时抛 HTTP 错误。

    一期任意登录用户都可访问(鉴权由 _proxy_gate 保证),这里不做归属校验;二期在这里
    接入「向应用主人发起访问申请」的审批判断。
    """
    short_id = label.rsplit("-", 1)[-1].strip().lower()
    app = await get_publish_service().get_published_app_for_proxy(short_id)
    if app is None:
        raise HTTPException(404, "应用不存在或已下线")
    port = _port_from_service_url(app.get("service_url") or "")
    if port is None:
        raise HTTPException(502, "应用地址暂不可用")
    return port


# --------------------------------------------------------------------------
# 子域登录:未登录浏览器访问 → 父域首页 http://app.ba.test/?redirect=...。
# 父域首页自己作为 OAuth redirect_uri,OAuth 回来后在 app.ba.test 补写
# Domain=<BLADE_APP_DOMAIN> 的平台 cookie,再跳回原子域。转发给上游 app 时会把这些
# cookie 剥掉——app 永远看不到 blade 凭据(见 _strip_auth_cookie)。
# --------------------------------------------------------------------------

# SDK 认证路由前缀(app.py: include_router(auth.router, prefix="/api/auth"))。
_SDK_LOGIN_PATH = "/api/auth/login"
_APP_DOMAIN_MARKER = ".app."
_APP_AUTH_STATE_SESSION_KEY = "blade_app_auth_state"
_APP_AUTH_STATE_TTL_SECONDS = 300


def _auth_cookie_name() -> str:
    return get_auth().config.cookie.name


def _auth_cookie_names() -> set[str]:
    names = {_auth_cookie_name()}
    try:
        refresh_name = get_auth().config.cookie.refresh_name
    except Exception:
        refresh_name = ""
    if refresh_name:
        names.add(refresh_name)
    return names


def _strip_auth_cookie(cookie_header: str) -> str:
    """把 blade 鉴权 cookie 从转发给上游 app 的 Cookie 头里删掉,别的 cookie 原样保留。
    上游 app 是不可信代码,不能让它看到我们种在父域上的平台凭据。"""
    if not cookie_header:
        return ""
    names = _auth_cookie_names()
    kept = [
        part.strip()
        for part in cookie_header.split(";")
        if part.strip() and part.strip().split("=", 1)[0].strip() not in names
    ]
    return "; ".join(kept)


def _wants_html(request: Request) -> bool:
    return "text/html" in request.headers.get("accept", "")


def _external_url(request: Request, path: str) -> str:
    """还原用户在浏览器里访问的子域外部地址(host 用 Host 头、path 是 app 的原始路径),
    登录后靠它 302 回到原页面。nginx 已经把外部路径重写成 /app-proxy/{label}/... 或
    /proxy/{sid}/{port}/...,所以这里不能用 request.url.path,要用路由拿到的原始 path。"""
    host = request.headers.get("host", "")
    scheme = request.headers.get("x-forwarded-proto") or request.url.scheme
    query = _strip_auth_query(request.url.query)
    url = f"{scheme}://{host}/{path.lstrip('/')}"
    return f"{url}?{query}" if query else url


def _is_app_subdomain_request(request: Request) -> bool:
    host_header = request.headers.get("host", "")
    try:
        parsed = urlsplit(f"//{host_header}")
    except ValueError:
        return False
    hostname = (parsed.hostname or "").lower()
    return _APP_DOMAIN_MARKER in hostname


def _is_app_parent_domain_request(request: Request) -> bool:
    configured = _configured_app_domain_parts()
    if configured is None:
        return False
    domain_host, domain_port = configured
    host_header = request.headers.get("host", "")
    try:
        parsed = urlsplit(f"//{host_header}")
    except ValueError:
        return False
    if (parsed.hostname or "").lower() != domain_host:
        return False
    if domain_port is not None and parsed.port != domain_port:
        return False
    return True


def _external_origin(request: Request) -> str:
    host = request.headers.get("host", "")
    scheme = request.headers.get("x-forwarded-proto") or request.url.scheme
    return f"{scheme}://{host}"


def _configured_app_domain_parts() -> tuple[str, int | None] | None:
    domain = app_domain.app_domain()
    if domain is None:
        return None
    try:
        parsed = urlsplit(f"//{domain}")
    except ValueError:
        return None
    hostname = (parsed.hostname or "").lower()
    if not hostname:
        return None
    return hostname, parsed.port


def _is_allowed_app_redirect(redirect_url: str) -> bool:
    configured = _configured_app_domain_parts()
    if configured is None:
        return False
    domain_host, domain_port = configured
    try:
        parsed = urlsplit(redirect_url)
    except ValueError:
        return False
    if parsed.scheme != (app_domain.app_scheme() or "http"):
        return False
    hostname = (parsed.hostname or "").lower()
    if hostname != domain_host and not hostname.endswith(f".{domain_host}"):
        return False
    if domain_port is not None and parsed.port != domain_port:
        return False
    return True


def _app_auth_broker_url(request: Request, redirect_url: str) -> str | None:
    configured = _configured_app_domain_parts()
    if configured is None:
        return None
    domain_host, domain_port = configured
    scheme = (
        app_domain.app_scheme()
        or request.headers.get("x-forwarded-proto")
        or request.url.scheme
    )
    host = domain_host if domain_port is None else f"{domain_host}:{domain_port}"
    return f"{scheme}://{host}/?{urlencode({'redirect': redirect_url})}"


def _token_max_age_seconds(token: str | None) -> int | None:
    if not token:
        return None
    try:
        claims = jwt.decode(token, options={"verify_signature": False})
    except jwt.PyJWTError:
        return None
    exp = claims.get("exp") if isinstance(claims, dict) else None
    if not isinstance(exp, (int, float)) or isinstance(exp, bool):
        return None
    remaining = int(exp - time.time())
    return remaining if remaining > 0 else None


def _set_parent_cookie(
    response: Response,
    *,
    key: str,
    value: str,
    max_age: int | None,
) -> None:
    configured = _configured_app_domain_parts()
    if configured is None:
        return
    domain_host, _ = configured
    cookie = get_auth().config.cookie
    response.set_cookie(
        key=key,
        value=value,
        max_age=max_age,
        httponly=True,
        path="/",
        samesite=cookie.same_site,
        secure=cookie.secure,
        domain=domain_host,
    )


def _set_parent_session_cookies(response: Response, token_set) -> None:
    cookie = get_auth().config.cookie
    _set_parent_cookie(
        response,
        key=cookie.name,
        value=token_set.access_token,
        max_age=token_set.expires_in or _token_max_age_seconds(token_set.access_token),
    )
    if token_set.refresh_token:
        _set_parent_cookie(
            response,
            key=cookie.refresh_name,
            value=token_set.refresh_token,
            max_age=cookie.refresh_max_age_seconds,
        )


def _app_auth_redirect_uri(request: Request, redirect: str) -> str:
    return f"{_external_origin(request)}/?{urlencode({'redirect': redirect})}"


def _app_auth_state_store(request: Request) -> dict[str, dict[str, object]]:
    raw = request.session.get(_APP_AUTH_STATE_SESSION_KEY, {})
    return raw if isinstance(raw, dict) else {}


def _store_app_auth_state(request: Request, redirect: str) -> str:
    now = time.time()
    states = {
        state: payload
        for state, payload in _app_auth_state_store(request).items()
        if isinstance(payload, dict)
        and isinstance(payload.get("expires_at"), (int, float))
        and float(payload["expires_at"]) > now
    }
    state = token_urlsafe(32)
    states[state] = {
        "redirect": redirect,
        "expires_at": now + _APP_AUTH_STATE_TTL_SECONDS,
    }
    request.session[_APP_AUTH_STATE_SESSION_KEY] = states
    return state


def _consume_app_auth_state(request: Request, state: str) -> str | None:
    states = _app_auth_state_store(request)
    payload = states.pop(state, None)
    request.session[_APP_AUTH_STATE_SESSION_KEY] = states
    if not isinstance(payload, dict):
        return None
    expires_at = payload.get("expires_at")
    redirect = payload.get("redirect")
    if not isinstance(expires_at, (int, float)) or float(expires_at) <= time.time():
        return None
    return redirect if isinstance(redirect, str) else None


def _app_auth_authorize_url(request: Request, redirect: str) -> str:
    auth = get_auth()
    state = _store_app_auth_state(request, redirect)
    redirect_uri = _app_auth_redirect_uri(request, redirect)
    public_base = build_public_casdoor_base(request, config=auth.config)
    query = urlencode(
        {
            "client_id": auth.config.oauth.client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": "openid profile email",
            "state": state,
        }
    )
    return f"{public_base}{auth.config.oauth.authorize_path}?{query}"


def _login_challenge(request: Request, next_url: str) -> Response:
    """浏览器未登录:给一个「需要登录」提示页 + 一个「登录」按钮。
    用户点按钮后去当前 host 自己的 /api/auth/login 完成登录。
    非浏览器(XHR/API)不给页面,仍回 401,让调用方自己处理。"""
    if not _wants_html(request):
        raise HTTPException(401, "Unauthorized")
    broker_url = (
        _app_auth_broker_url(request, next_url)
        if _is_allowed_app_redirect(next_url)
        else None
    )
    if broker_url is None:
        encoded_next = quote(next_url, safe="")
        login_url = f"{_SDK_LOGIN_PATH}?next={encoded_next}"
    else:
        login_url = broker_url
    auto_login_script = ""
    if broker_url is not None and _is_app_subdomain_request(request):
        auto_key = quote(f"blade-app-login-auto:{next_url}", safe="")
        auto_login_script = (
            "<script>"
            "(function(){"
            f"var key='{auto_key}';"
            "try{"
            "if(window.sessionStorage&&sessionStorage.getItem(key)==='1')return;"
            "if(window.sessionStorage)sessionStorage.setItem(key,'1');"
            "}catch(e){}"
            "window.setTimeout(function(){"
            "var link=document.getElementById('login-link');"
            "if(!link)return;"
            "if(window.self!==window.top){link.target='_blank';return;}"
            "window.location.replace(link.href);"
            "},200);"
            "})();"
            "</script>"
        )
    html = (
        '<!doctype html><html lang="zh"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        "<title>需要登录</title></head>"
        '<body style="font-family:system-ui,-apple-system,sans-serif;color:#1f2937;'
        "display:flex;min-height:100vh;align-items:center;justify-content:center;"
        'margin:0;background:#f9fafb">'
        '<div style="text-align:center;max-width:26rem;padding:2rem">'
        '<h1 style="font-size:1.25rem;margin:0 0 .5rem">访问此页面需要登录</h1>'
        '<p style="color:#6b7280;line-height:1.7;margin:0 0 1.5rem">'
        "登录后即可访问该应用。</p>"
        f'<a id="login-link" href="{html_lib.escape(login_url, quote=True)}" style="display:inline-block;padding:.6rem 1.6rem;'
        "background:#2563eb;color:#fff;text-decoration:none;border-radius:.5rem;"
        'font-size:.95rem">登录</a>'
        f"</div>{auto_login_script}</body></html>"
    )
    return HTMLResponse(html, status_code=401)


def _friendly_error(
    request: Request, status_code: int, title: str, message: str
) -> Response:
    """代理到子域时的错误(上游没起、应用下线等):浏览器给一个干净的中文提示页,
    非浏览器(XHR/API)给精简文本。用户看到的是子域地址,别把内部原文露成一行裸文本。"""
    if not _wants_html(request):
        return Response(message, status_code=status_code)
    html = (
        '<!doctype html><html lang="zh"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        f"<title>{title}</title></head>"
        '<body style="font-family:system-ui,-apple-system,sans-serif;color:#1f2937;'
        "display:flex;min-height:100vh;align-items:center;justify-content:center;"
        'margin:0;background:#f9fafb">'
        '<div style="text-align:center;max-width:26rem;padding:2rem">'
        f'<h1 style="font-size:1.25rem;margin:0 0 .5rem">{title}</h1>'
        f'<p style="color:#6b7280;line-height:1.7;margin:0">{message}</p>'
        "</div></body></html>"
    )
    return HTMLResponse(html, status_code=status_code)


async def _proxy_gate(
    request: Request, next_url: str
) -> tuple[AuthenticatedUser | None, Response | None]:
    """统一鉴权。返回 (auth, None) 放行;(None, response) 表示直接回这个响应
    (未登录浏览器 → 跳登录的 302)。"""
    try:
        auth = await authenticate_request(request)
    except HTTPException as exc:
        if exc.status_code == 401:
            return None, _login_challenge(request, next_url)
        raise
    return auth, None


@router.get("/")
async def app_auth_root(
    request: Request,
    redirect: str | None = None,
    code: str | None = None,
    state: str | None = None,
) -> Response:
    if not _is_app_parent_domain_request(request):
        raise HTTPException(404, "Not Found")
    if redirect is None:
        raise HTTPException(400, "redirect is required")
    if not _is_allowed_app_redirect(redirect):
        raise HTTPException(400, "redirect origin is not allowed")
    if code is not None:
        if not state:
            raise HTTPException(400, "Invalid state")
        stored_redirect = _consume_app_auth_state(request, state)
        if stored_redirect != redirect:
            raise HTTPException(400, "Invalid state")
        auth = get_auth()
        try:
            token_set = await auth._oidc.exchange_code(  # type: ignore[attr-defined]
                code,
                _app_auth_redirect_uri(request, redirect),
            )
            claims = await auth._verifier.verify(token_set.access_token)  # type: ignore[attr-defined]
            await call_provision_user(auth.provisioner, _build_casdoor_claims(claims))
        except InvalidTokenError as exc:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Unauthorized") from exc
        except JwksUnavailableError as exc:
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE, "JWKS unavailable"
            ) from exc
        except (CasdoorError, UserProvisionError) as exc:
            raise HTTPException(
                status.HTTP_500_INTERNAL_SERVER_ERROR, str(exc)
            ) from exc
        response = RedirectResponse(redirect, status_code=302)
        _set_parent_session_cookies(response, token_set)
        return response
    try:
        auth = await authenticate_request(request)
    except HTTPException as exc:
        if exc.status_code != 401:
            raise
        return RedirectResponse(
            _app_auth_authorize_url(request, redirect), status_code=302
        )
    if not auth.token:
        raise HTTPException(401, "Unauthorized")
    token_set = type(
        "AppAuthTokenSet",
        (),
        {
            "access_token": auth.token,
            "refresh_token": None,
            "expires_in": _token_max_age_seconds(auth.token),
        },
    )()
    response = RedirectResponse(redirect, status_code=302)
    _set_parent_session_cookies(response, token_set)
    return response


def _request_headers(
    request: Request, *, preserve_public_host: bool = False
) -> dict[str, str]:
    headers: dict[str, str] = {}
    for key, value in request.headers.items():
        lower = key.lower()
        if lower in HOP_BY_HOP_HEADERS or lower == "host":
            continue
        if lower == "cookie":
            value = _strip_auth_cookie(value)
            if not value:
                continue
        headers[key] = value
    public_host = request.headers.get("host", "")
    if preserve_public_host and public_host:
        headers["host"] = public_host
    headers["x-forwarded-host"] = request.headers.get("host", "")
    headers["x-forwarded-proto"] = request.url.scheme
    return headers


def _set_cookie_values(headers: httpx.Headers) -> list[str]:
    return list(headers.get_list("set-cookie"))


def _is_platform_set_cookie(value: str) -> bool:
    first = value.split(";", 1)[0]
    name = first.split("=", 1)[0].strip()
    return name in _auth_cookie_names()


def _response_headers_for_app_proxy(headers: httpx.Headers) -> dict[str, str]:
    return {
        key: value
        for key, value in _response_headers(headers).items()
        if key.lower() != "set-cookie"
    }


def _append_app_set_cookie_headers(response: Response, headers: httpx.Headers) -> None:
    for value in _set_cookie_values(headers):
        if _is_platform_set_cookie(value):
            continue
        response.raw_headers.append((b"set-cookie", value.encode("latin-1")))


def _websocket_headers(websocket: WebSocket) -> dict[str, str]:
    headers: dict[str, str] = {}
    for key, value in websocket.headers.items():
        lower = key.lower()
        if (
            lower in HOP_BY_HOP_HEADERS
            or lower == "host"
            or lower.startswith("sec-websocket")
        ):
            continue
        if lower == "cookie":
            value = _strip_auth_cookie(value)
            if not value:
                continue
        headers[key] = value
    headers["x-forwarded-host"] = websocket.headers.get("host", "")
    headers["x-forwarded-proto"] = websocket.url.scheme
    return headers


async def _forward_http(
    request: Request,
    port: int,
    path: str,
    *,
    preserve_public_host: bool = False,
) -> Response:
    """把请求流式反代到本机 ``port``。上游端口的归属/存在性由调用方先校验。"""
    target = _target_url(port, path, request.url.query)
    try:
        req = _client.build_request(
            request.method,
            target,
            headers=_request_headers(
                request, preserve_public_host=preserve_public_host
            ),
            content=request.stream(),
        )
        resp = await _client.send(req, stream=True)
    except httpx.HTTPError as exc:
        logger.warning(
            "port proxy failed: port=%s method=%s path=/%s error=%s",
            port,
            request.method,
            path,
            exc,
        )
        return _friendly_error(
            request,
            502,
            "应用暂时无法访问",
            "可能是服务未启动或异常退出。请让智能体进行排查或重启后再访问。",
        )
    response = StreamingResponse(
        resp.aiter_raw(),
        status_code=resp.status_code,
        headers=_response_headers_for_app_proxy(resp.headers),
        background=BackgroundTask(resp.aclose),
    )
    _append_app_set_cookie_headers(response, resp.headers)
    return response


async def _proxy_sandbox(
    request: Request, session_id: str, port: int, path: str
) -> Response:
    auth, challenge = await _proxy_gate(request, _external_url(request, path))
    if challenge is not None:
        return challenge
    assert auth is not None  # gate 放行时一定有 auth
    _require_owned_sandbox_port(session_id, port, auth)
    return await _forward_http(request, port, path)


@router.api_route("/proxy/{session_id}/{port}", methods=_PROXY_METHODS)
async def proxy_sandbox_port_root(
    request: Request,
    session_id: str,
    port: int,
) -> Response:
    return await _proxy_sandbox(request, session_id, port, "")


@router.api_route("/proxy/{session_id}/{port}/{path:path}", methods=_PROXY_METHODS)
async def proxy_sandbox_port_path(
    request: Request,
    session_id: str,
    port: int,
    path: str,
) -> Response:
    return await _proxy_sandbox(request, session_id, port, path)


@router.websocket("/proxy/{session_id}/{port}")
async def proxy_sandbox_port_websocket_root(
    websocket: WebSocket,
    session_id: str,
    port: int,
) -> None:
    await _proxy_websocket(websocket, session_id, port, "")


@router.websocket("/proxy/{session_id}/{port}/{path:path}")
async def proxy_sandbox_port_websocket_path(
    websocket: WebSocket,
    session_id: str,
    port: int,
    path: str,
) -> None:
    await _proxy_websocket(websocket, session_id, port, path)


async def _proxy_websocket(
    websocket: WebSocket,
    session_id: str,
    port: int,
    path: str,
) -> None:
    try:
        auth = await authenticate_request(websocket)  # type: ignore[arg-type]
        _require_owned_sandbox_port(session_id, port, auth)
    except HTTPException as exc:
        await websocket.close(code=1008, reason=str(exc.detail))
        return
    target = _target_url(port, path, websocket.url.query).replace("http://", "ws://", 1)
    await websocket.accept()
    try:
        async with websockets.connect(
            target,
            max_size=None,
            open_timeout=10,
            additional_headers=_websocket_headers(websocket),
        ) as upstream:
            await _pump_websocket(websocket, upstream)
    except (OSError, websockets.WebSocketException) as exc:
        logger.warning(
            "sandbox port websocket proxy failed: session=%s port=%s path=/%s error=%s",
            session_id,
            port,
            path,
            exc,
        )
        await _safe_close(websocket, 1011, "sandbox port unavailable")


async def _pump_websocket(client: WebSocket, upstream) -> None:
    async def client_to_upstream() -> None:
        try:
            while True:
                msg = await client.receive()
                if msg["type"] == "websocket.disconnect":
                    return
                if (data := msg.get("bytes")) is not None:
                    await upstream.send(data)
                elif (text := msg.get("text")) is not None:
                    await upstream.send(text)
        except (WebSocketDisconnect, RuntimeError):
            return

    async def upstream_to_client() -> None:
        try:
            async for message in upstream:
                if isinstance(message, bytes):
                    await client.send_bytes(message)
                else:
                    await client.send_text(message)
        except websockets.WebSocketException:
            return

    done, pending = await asyncio.wait(
        {
            asyncio.create_task(client_to_upstream()),
            asyncio.create_task(upstream_to_client()),
        },
        return_when=asyncio.FIRST_COMPLETED,
    )
    for task in pending:
        task.cancel()


async def _safe_close(websocket: WebSocket, code: int, reason: str) -> None:
    try:
        await websocket.close(code=code, reason=reason)
    except RuntimeError:
        pass


# --------------------------------------------------------------------------
# 已发布应用域名代理：{product_name}-{short_id}.<域名> → nginx → /app-proxy/{label}
# 沙盒开发端口(/proxy/...)是会话私有、按端口归属校验;这里是「已发布应用」,按 short_id
# 查发布信息反解宿主端口再转发,一期任意登录用户可访问(见 _resolve_published_port)。
# --------------------------------------------------------------------------


async def _proxy_published_app(request: Request, label: str, path: str) -> Response:
    _, challenge = await _proxy_gate(request, _external_url(request, path))
    if challenge is not None:
        return challenge
    try:
        port = await _resolve_published_port(label)
    except HTTPException as exc:
        if not _wants_html(request):
            raise
        if exc.status_code == 404:
            return _friendly_error(
                request,
                404,
                "应用不存在或已下线",
                "没有找到这个应用，它可能尚未发布，或者已经下线。",
            )
        return _friendly_error(
            request,
            exc.status_code,
            "应用暂时无法访问",
            "可能是服务未启动或异常退出。请让智能体进行排查或重启后再访问。",
        )
    return await _forward_http(request, port, path, preserve_public_host=True)


@router.api_route("/app-proxy/{label}", methods=_PROXY_METHODS)
async def proxy_published_app_root(request: Request, label: str) -> Response:
    return await _proxy_published_app(request, label, "")


@router.api_route("/app-proxy/{label}/{path:path}", methods=_PROXY_METHODS)
async def proxy_published_app_path(request: Request, label: str, path: str) -> Response:
    return await _proxy_published_app(request, label, path)


@router.websocket("/app-proxy/{label}")
async def proxy_published_app_websocket_root(
    websocket: WebSocket,
    label: str,
) -> None:
    await _proxy_published_app_websocket(websocket, label, "")


@router.websocket("/app-proxy/{label}/{path:path}")
async def proxy_published_app_websocket_path(
    websocket: WebSocket,
    label: str,
    path: str,
) -> None:
    await _proxy_published_app_websocket(websocket, label, path)


async def _proxy_published_app_websocket(
    websocket: WebSocket,
    label: str,
    path: str,
) -> None:
    try:
        await authenticate_request(websocket)  # type: ignore[arg-type]
        port = await _resolve_published_port(label)
    except HTTPException as exc:
        await websocket.close(code=1008, reason=str(exc.detail))
        return
    target = _target_url(port, path, websocket.url.query).replace("http://", "ws://", 1)
    await websocket.accept()
    try:
        async with websockets.connect(
            target,
            max_size=None,
            open_timeout=10,
            additional_headers=_websocket_headers(websocket),
        ) as upstream:
            await _pump_websocket(websocket, upstream)
    except (OSError, websockets.WebSocketException) as exc:
        logger.warning(
            "published app websocket proxy failed: label=%s path=/%s error=%s",
            label,
            path,
            exc,
        )
        await _safe_close(websocket, 1011, "app port unavailable")
