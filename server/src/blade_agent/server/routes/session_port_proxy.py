"""Authenticated proxy from public preview hosts to a user's sandbox ports."""

from __future__ import annotations

import asyncio
import logging
import os
import ssl
from dataclasses import dataclass
from urllib.parse import parse_qsl, quote, urlencode, urlsplit

import httpx
import websockets
from fastapi import (
    APIRouter,
    HTTPException,
    Request,
    WebSocket,
    WebSocketDisconnect,
)
from starlette.background import BackgroundTask
from starlette.responses import HTMLResponse, Response, StreamingResponse

from blade_agent.host.sessions import is_daemon_backed
from blade_agent.host.app_domain import host_from_header, is_app_host
from blade_agent.server.api_key_middleware import SDK_PAT_COOKIE_NAME
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.auth_setup import authenticate_request, get_auth
from blade_agent.server.deps import (
    get_engine,
    get_publish_service,
    get_sandbox_port_pool,
    get_session_runtime_index,
)
from blade_agent.server.routes.sessions_helpers import _get_owned_session
from blade_agent.server.session_route_proxy import HOP_BY_HOP_HEADERS, _forward_headers, _response_headers

logger = logging.getLogger(__name__)

router = APIRouter(tags=["session-port-proxy"])

_PROXY_HOST = os.environ.get("BLADE_SANDBOX_PORT_PROXY_HOST", "127.0.0.1")
_TIMEOUT = httpx.Timeout(connect=5.0, read=None, write=30.0, pool=5.0)
_LIMITS = httpx.Limits(max_connections=512, max_keepalive_connections=128)
# 这个 client 只连 _PROXY_HOST（loopback/内网代理目标，见 _target_url），从不用于
# 真正对外的请求——即使上游用 https（health_check 声明过），证书也是签给应用
# 真实域名的，拿它去验证 127.0.0.1 这个连接目标必然主机名不匹配，握手直接失败
# （Codex review 指出的真实问题）。跳过证书校验对这条内部 loopback 链路是安全的：
# 风险模型是"进程内到同宿主机另一个端口"，不是"经公网连未知服务器"。
_client = httpx.AsyncClient(
    timeout=_TIMEOUT,
    limits=_LIMITS,
    follow_redirects=False,
    trust_env=False,
    verify=False,
)
# websockets.connect() 走 wss 时同理，需要显式给一个不校验证书的 SSLContext，
# 不给的话它会用默认上下文（校验主机名/证书链），对 loopback 目标同样会失败。
_INSECURE_WSS_CONTEXT = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
_INSECURE_WSS_CONTEXT.check_hostname = False
_INSECURE_WSS_CONTEXT.verify_mode = ssl.CERT_NONE
_AUTH_QUERY_KEYS = frozenset({"token"})
_PROXY_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]


async def close_proxy_client() -> None:
    await _client.aclose()


def _is_daemon_session(session_id: str) -> bool:
    try:
        binding = get_session_runtime_index().get(session_id)
    except Exception:
        return False
    return binding is not None and is_daemon_backed(getattr(binding, "runtime_type", ""))


def _strip_auth_query(raw_query: str) -> str:
    if not raw_query:
        return ""
    kept = [
        (key, value)
        for key, value in parse_qsl(raw_query, keep_blank_values=True)
        if key not in _AUTH_QUERY_KEYS
    ]
    return urlencode(kept, doseq=True)


def _target_url(port: int, path: str, raw_query: str, *, scheme: str = "http") -> str:
    """沙盒开发端口没有 scheme 概念,一律用默认的 http；已发布应用的端口是否走
    https 由 service_url 里存的 scheme 决定(同一台机器上的容器如果自己内部
    终止了 TLS,拿明文 http 去连会直接握手失败),调用方从 service_url 解析出
    scheme 后传进来,不能在这里写死。"""
    target_path = "/" + path.lstrip("/")
    query = _strip_auth_query(raw_query)
    url = f"{scheme}://{_PROXY_HOST}:{port}{target_path}"
    if query:
        url = f"{url}?{query}"
    return url


def _as_websocket_url(url: str) -> str:
    if url.startswith("https://"):
        return "wss://" + url[len("https://") :]
    return "ws://" + url[len("http://") :]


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


def _scheme_and_port_from_service_url(service_url: str) -> tuple[str, int] | None:
    """从已发布应用记录的 ``service_url``(形如 ``http://127.0.0.1:<port>/``)反解
    scheme 和宿主端口。该地址是发布时写死的 loopback 地址,已发布容器跟 server
    同宿主机,直接连这个端口即可——但 scheme 不能一并丢弃硬编码成 http:
    健康检查声明过 https 的应用,容器内部就是只认 TLS 的,拿明文 http 去连会直接
    握手失败(502),必须原样带着 service_url 里算出来的 scheme 一起转发。"""
    try:
        parsed = urlsplit(service_url)
    except ValueError:
        return None
    port = parsed.port
    if port is None or not 1 <= port <= 65535:
        return None
    scheme = parsed.scheme or "http"
    return scheme, port


async def _resolve_published_target(label: str) -> tuple[str, int]:
    """把对外域名 ``{product_name}-{short_id}.<域名>`` 的最左标签解析成已发布应用的
    scheme + 宿主端口。

    只按 short_id 路由——short_id 是最后一个 ``-`` 段(product_name 只是装饰前缀,可含
    连字符/中文转写/为空,都不影响命中)。查不到在线应用或地址不可用时抛 HTTP 错误。

    一期任意登录用户都可访问(鉴权由 _proxy_gate 保证),这里不做归属校验;二期在这里
    接入「向应用主人发起访问申请」的审批判断。
    """
    short_id = label.rsplit("-", 1)[-1].strip().lower()
    app = await get_publish_service().get_published_app_for_proxy(short_id)
    if app is None:
        raise HTTPException(404, "应用不存在或已下线")
    resolved = _scheme_and_port_from_service_url(app.get("service_url") or "")
    if resolved is None:
        raise HTTPException(502, "应用地址暂不可用")
    return resolved


# --------------------------------------------------------------------------
# 子域登录:未登录浏览器访问 → 302 到 SDK 登录端点(/api/auth/login),由它按当前子域
# host 拼 redirect_uri、跳 Casdoor;Casdoor 已有会话则静默回 code → 回调种该子域自己
# host-only 的 cookie(跟 agent/hub 各站独立 cookie 完全一致,靠 Casdoor SSO 无缝)。
# 这些 /api/auth/* 路径由 nginx 直接转到 BA 真路由(不进 /app-proxy,见 app-localhost.conf)。
# 转发给上游 app 时会把这个 cookie 剥掉——app 永远看不到 blade 凭据(见 _strip_auth_cookie)。
# --------------------------------------------------------------------------

# SDK 认证路由前缀(app.py: include_router(auth.router, prefix="/api/auth"))。登录端点
# 是 /api/auth/login,接受 ?next= 决定登录后回跳到哪。
_SDK_LOGIN_PATH = "/api/auth/login"
# 应用自己的登录也可能接受 next;这个标记只由平台生成,供 app 子域 nginx 区分平台登录。
_PLATFORM_LOGIN_MARKER = "blade_login=1"


def _auth_cookie_name() -> str:
    return get_auth().config.cookie.name


def _refresh_cookie_name() -> str:
    return get_auth().config.cookie.refresh_name


def _platform_cookie_names() -> frozenset[str]:
    """平台种在子域上的整个 cookie 家族。

    判据是"名字属于平台"而不是"是不是那条 access cookie":refresh cookie 单独就能
    POST /api/auth/refresh 换出一枚全新的 access token 并无限续期,漏给应用等于漏了
    完整身份。而且这条路走的是应用**服务端**的 replay——没有 Origin 头、Host 是平台
    域名,app_domain_guard 那两条规则(按 Origin 剥 cookie、按 Host 限制 /api/auth/*)
    防的都是浏览器侧,一条都拦不住。

    blade_sdk_pat 一并纳入:它现在只靠 ``Path=/api/auth/sdk/`` 发不到应用路径,而它装
    的是一条不会过期的 PAT,不该只押在 Path 这一层上。
    """
    return frozenset(
        {_auth_cookie_name(), _refresh_cookie_name(), SDK_PAT_COOKIE_NAME}
    )


def _strip_auth_cookie(cookie_header: str) -> str:
    """把 blade 鉴权 cookie 从转发给上游 app 的 Cookie 头里删掉,别的 cookie 原样保留。
    上游 app 是不可信代码,不能让它看到我们种在子域上的会话 JWT。"""
    if not cookie_header:
        return ""
    names = _platform_cookie_names()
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
    return is_app_host(host_from_header(request.headers.get("host", "")))


def _login_challenge(request: Request, next_url: str) -> Response:
    """浏览器未授权:给一个「需要授权」提示页 + 一个「授权」按钮。
    用户点按钮后去当前 host 自己的 /api/auth/login 完成登录或 SSO 授权。
    非浏览器(XHR/API)不给页面,仍回 401,让调用方自己处理。"""
    if not _wants_html(request):
        raise HTTPException(401, "Unauthorized")
    encoded_next = quote(next_url, safe="")
    login_url = f"{_SDK_LOGIN_PATH}?next={encoded_next}&{_PLATFORM_LOGIN_MARKER}"
    auto_login_script = ""
    if _is_app_subdomain_request(request):
        auto_key = quote(f"blade-app-login-auto:{next_url}", safe="")
        auto_login_script = (
            "<script>"
            "(function(){"
            f"var key='{auto_key}';"
            "var link=document.getElementById('login-link');"
            "if(!link)return;"
            "if(window.self!==window.top){link.target='_blank';link.rel='noopener';return;}"
            "try{"
            "if(window.sessionStorage&&sessionStorage.getItem(key)==='1')return;"
            "if(window.sessionStorage)sessionStorage.setItem(key,'1');"
            "}catch(e){}"
            "window.setTimeout(function(){"
            "window.location.replace(link.href);"
            "},200);"
            "})();"
            "</script>"
        )
    html = (
        '<!doctype html><html lang="zh"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        "<title>需要授权</title></head>"
        '<body style="font-family:system-ui,-apple-system,sans-serif;color:#1f2937;'
        "display:flex;min-height:100vh;align-items:center;justify-content:center;"
        'margin:0;background:#f9fafb">'
        '<div style="text-align:center;max-width:26rem;padding:2rem">'
        '<h1 style="font-size:1.25rem;margin:0 0 .5rem">在当前浏览器访问此页面需要授权</h1>'
        '<p style="color:#6b7280;line-height:1.7;margin:0 0 1.5rem">'
        "授权一次后即可访问该应用。</p>"
        f'<a id="login-link" href="{login_url}" style="display:inline-block;padding:.6rem 1.6rem;'
        "background:#2563eb;color:#fff;text-decoration:none;border-radius:.5rem;"
        'font-size:.95rem">授权</a>'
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


def _bearer_credentials(header_value: str) -> str:
    """取 ``Authorization: Bearer <x>`` 里的 x;不是 Bearer 或为空返回空串。

    跟 SDK ``_extract_token`` 认的形状保持一致——``Basic``、畸形 scheme 之类它不会当成
    凭据,这里也就不能把它当成"平台可能拥有的头"。
    """
    scheme, _, credentials = header_value.partition(" ")
    return credentials.strip() if scheme.lower() == "bearer" else ""


@dataclass(frozen=True)
class _AppVisitor:
    """代理路由的鉴权结果。

    ``platform_bearer`` 表示这次请求的 ``Authorization`` 是**平台自己的**凭据(验得过)。
    它跟 cookie 一样属于平台,转发前必须剥掉:不剥的话,脚本用 PAT 访问一次已发布应用,
    就等于把这条 PAT 交给那个不可信应用一次。验不过的那种属于上游应用,原样转发。
    """

    auth: AuthenticatedUser
    platform_bearer: bool


async def _authenticate_app_visitor(connection: Request) -> _AppVisitor:
    """应用代理路由上的访客身份:``Authorization`` 先按平台凭据试,验不过再回落 cookie。

    这些 host 上的 ``Authorization`` 有两种可能的主人,平台没法从头本身分辨:

    - 平台自己的:脚本 / SDK 接入方用 ``sk-blade-*`` PAT 或平台 JWT 访问已发布应用,
      它们手上没有浏览器 cookie,这个头是唯一的凭据。
    - 上游应用的:自带鉴权的应用(PocketBase 之类)每个请求都带自己的 token,而且
      _request_headers / _websocket_headers 会把它原样转发过去。

    所以判据是"验得过就是平台的,验不过就是应用的",而不是二选一地只认一种。只认
    Bearer 会让应用的 token 被拿去验 Casdoor 签名、验不过整站 401(哪怕 cookie 有效);
    只认 cookie 又会把上面第一类调用方全部挡死。

    回落只可能落到 cookie 这一个身份上,而 cookie 本来就是请求方自己持有的凭据,
    不存在提权。cookie 反过来只归平台:转发前由 _strip_auth_cookie 摘掉,应用看不到。
    """
    bearer = _bearer_credentials(connection.headers.get("authorization", ""))
    try:
        # 带了 Bearer 时 SDK 必定用它(_extract_token 里 Bearer 无条件优先),所以这一步
        # 认成功就说明这条 Bearer 是平台的。
        return _AppVisitor(await authenticate_request(connection), bool(bearer))
    except HTTPException as exc:
        # 只有"这条 Bearer 不是平台凭据"才回落;503(JWKS 不可用)之类必须原样抛出,
        # 否则会被误当成应用 token 而掩盖真实故障。
        if exc.status_code != 401 or not bearer:
            raise
    return _AppVisitor(
        await authenticate_request(connection, ignore_bearer_header=True), False
    )


async def _proxy_gate(
    request: Request, next_url: str
) -> tuple[_AppVisitor | None, Response | None]:
    """统一鉴权。返回 (visitor, None) 放行;(None, response) 表示直接回这个响应
    (未登录浏览器 → 跳登录的 302)。"""
    try:
        visitor = await _authenticate_app_visitor(request)
    except HTTPException as exc:
        if exc.status_code == 401:
            return None, _login_challenge(request, next_url)
        raise
    return visitor, None


def _drop_authorization(headers: dict[str, str]) -> None:
    """平台自己的 Bearer 不能落到不可信应用手里,跟 _strip_auth_cookie 是一回事。"""
    for key in [key for key in headers if key.lower() == "authorization"]:
        del headers[key]


def _request_headers(
    request: Request,
    *,
    preserve_public_host: bool = False,
    strip_authorization: bool = False,
) -> dict[str, str]:
    headers = _forward_headers(request.headers)
    if strip_authorization:
        _drop_authorization(headers)
    if "cookie" in headers:
        headers["cookie"] = _strip_auth_cookie(headers["cookie"])
        if not headers["cookie"]:
            del headers["cookie"]
    public_host = request.headers.get("host", "")
    if preserve_public_host and public_host:
        headers["host"] = public_host
    headers["x-forwarded-host"] = request.headers.get("host", "")
    headers["x-forwarded-proto"] = request.url.scheme
    return headers


def _request_has_body(request: Request) -> bool:
    if request.headers.get("transfer-encoding"):
        return True
    content_length = request.headers.get("content-length")
    if content_length is None:
        return False
    try:
        return int(content_length) > 0
    except ValueError:
        return True


def _set_cookie_values(headers: httpx.Headers) -> list[str]:
    return list(headers.get_list("set-cookie"))


def _is_platform_set_cookie(value: str) -> bool:
    """应用回的 Set-Cookie 里,平台 cookie 家族一律拦下——放过去等于让应用在这个
    子域上种下它自己控制的会话或 refresh token(会话固定)。"""
    first = value.split(";", 1)[0]
    name = first.split("=", 1)[0].strip()
    return name in _platform_cookie_names()


def _response_headers_for_app_proxy(headers: httpx.Headers) -> dict[str, str]:
    return {
        key: value
        for key, value in _response_headers(headers).items()
        if key.lower() != "set-cookie"
    }


def _sets_cookie_domain(value: str) -> bool:
    """上游 Set-Cookie 带了 ``Domain=`` 属性。应用只能种自己 host 的 cookie——带 Domain 的
    会落到父域(比如 ``Domain=bladeai.com.cn``),随请求发给 agent/hub/oauth,把平台登录态搅乱。"""
    return any(
        part.strip().lower().startswith("domain=")
        for part in value.split(";")[1:]
    )


def _append_app_set_cookie_headers(response: Response, headers: httpx.Headers) -> None:
    for value in _set_cookie_values(headers):
        if _is_platform_set_cookie(value) or _sets_cookie_domain(value):
            continue
        response.raw_headers.append((b"set-cookie", value.encode("latin-1")))


def _websocket_headers(
    websocket: WebSocket, *, strip_authorization: bool = False
) -> dict[str, str]:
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
    if strip_authorization:
        _drop_authorization(headers)
    headers["x-forwarded-host"] = websocket.headers.get("host", "")
    headers["x-forwarded-proto"] = websocket.url.scheme
    return headers


async def _forward_http(
    request: Request,
    port: int,
    path: str,
    *,
    scheme: str = "http",
    preserve_public_host: bool = False,
    strip_authorization: bool = False,
) -> Response:
    """把请求流式反代到本机 ``port``。上游端口的归属/存在性由调用方先校验。"""
    target = _target_url(port, path, request.url.query, scheme=scheme)
    content = request.stream() if _request_has_body(request) else None
    try:
        req = _client.build_request(
            request.method,
            target,
            headers=_request_headers(
                request,
                preserve_public_host=preserve_public_host,
                strip_authorization=strip_authorization,
            ),
            content=content,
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
    visitor, challenge = await _proxy_gate(request, _external_url(request, path))
    if challenge is not None:
        return challenge
    assert visitor is not None  # gate 放行时一定有身份
    _require_owned_sandbox_port(session_id, port, visitor.auth)
    return await _forward_http(
        request, port, path, strip_authorization=visitor.platform_bearer
    )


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
        visitor = await _authenticate_app_visitor(websocket)  # type: ignore[arg-type]
        _require_owned_sandbox_port(session_id, port, visitor.auth)
    except HTTPException as exc:
        await websocket.close(code=1008, reason=str(exc.detail))
        return
    target = _as_websocket_url(_target_url(port, path, websocket.url.query))
    await websocket.accept()
    try:
        async with websockets.connect(
            target,
            max_size=None,
            open_timeout=10,
            additional_headers=_websocket_headers(
                websocket, strip_authorization=visitor.platform_bearer
            ),
            ssl=_INSECURE_WSS_CONTEXT if target.startswith("wss://") else None,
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
# 查发布信息反解 scheme + 宿主端口再转发,一期任意登录用户可访问(见 _resolve_published_target)。
# --------------------------------------------------------------------------


async def _proxy_published_app(request: Request, label: str, path: str) -> Response:
    visitor, challenge = await _proxy_gate(request, _external_url(request, path))
    if challenge is not None:
        return challenge
    assert visitor is not None  # gate 放行时一定有身份
    try:
        scheme, port = await _resolve_published_target(label)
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
    return await _forward_http(
        request,
        port,
        path,
        scheme=scheme,
        preserve_public_host=True,
        strip_authorization=visitor.platform_bearer,
    )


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
        visitor = await _authenticate_app_visitor(websocket)  # type: ignore[arg-type]
        scheme, port = await _resolve_published_target(label)
    except HTTPException as exc:
        await websocket.close(code=1008, reason=str(exc.detail))
        return
    target = _as_websocket_url(_target_url(port, path, websocket.url.query, scheme=scheme))
    await websocket.accept()
    try:
        async with websockets.connect(
            target,
            max_size=None,
            open_timeout=10,
            additional_headers=_websocket_headers(
                websocket, strip_authorization=visitor.platform_bearer
            ),
            ssl=_INSECURE_WSS_CONTEXT if target.startswith("wss://") else None,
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
