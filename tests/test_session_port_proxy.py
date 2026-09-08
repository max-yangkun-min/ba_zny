from __future__ import annotations

from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException
from starlette.responses import StreamingResponse
from starlette.requests import Request
from starlette.websockets import WebSocket

from blade_agent.server import auth_setup as auth_setup_module
from blade_agent.server.api_key_middleware import SDK_PAT_COOKIE_NAME
from blade_agent.server.auth import AuthenticatedUser, UserDB
from blade_agent.server.routes import session_port_proxy


def _make_request(
    *,
    method: str = "GET",
    path: str = "/",
    query: str = "",
    headers: dict[str, str] | None = None,
    scheme: str = "http",
    host: str = "my-app-k3m9x2ab.app.localhost",
) -> Request:
    hdrs = {"host": host, **(headers or {})}
    raw = [(k.lower().encode(), v.encode()) for k, v in hdrs.items()]
    scope = {
        "type": "http",
        "method": method,
        "scheme": scheme,
        "path": path,
        "raw_path": path.encode(),
        "query_string": query.encode(),
        "headers": raw,
        "server": (host, 80),
        "client": ("1.2.3.4", 0),
    }
    return Request(scope)


def _make_websocket(
    *,
    path: str = "/ws",
    query: str = "",
    headers: dict[str, str] | None = None,
    host: str = "my-app-k3m9x2ab.app.localhost",
) -> WebSocket:
    hdrs = {"host": host, **(headers or {})}
    scope = {
        "type": "websocket",
        "scheme": "ws",
        "path": path,
        "raw_path": path.encode(),
        "query_string": query.encode(),
        "headers": [(k.lower().encode(), v.encode()) for k, v in hdrs.items()],
        "server": (host, 80),
        "client": ("1.2.3.4", 0),
    }

    async def _noop(*_args, **_kwargs):  # pragma: no cover - 只为构造对象
        return {}

    return WebSocket(scope, receive=_noop, send=_noop)


@pytest.mark.asyncio
async def test_forward_http_does_not_add_body_to_bodyless_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, object] = {}

    class FakeClient:
        def build_request(
            self, request_method: str, url: str, **kwargs
        ) -> httpx.Request:
            captured["method"] = request_method
            captured["content"] = kwargs.get("content")
            return httpx.Request(request_method, url)

        async def send(self, request: httpx.Request, *, stream: bool) -> httpx.Response:
            return httpx.Response(200, content=b"ok", request=request)

    monkeypatch.setattr(session_port_proxy, "_client", FakeClient())

    response = await session_port_proxy._forward_http(
        _make_request(method="GET"), 3000, "api/health"
    )

    assert response.status_code == 200
    assert captured == {"method": "GET", "content": None}


@pytest.mark.parametrize(
    "method,headers",
    [
        ("GET", {"content-length": "5"}),
        ("HEAD", {"transfer-encoding": "chunked"}),
        ("POST", {"content-length": "5"}),
    ],
)
@pytest.mark.asyncio
async def test_forward_http_streams_request_when_body_is_present(
    monkeypatch: pytest.MonkeyPatch,
    method: str,
    headers: dict[str, str],
) -> None:
    captured: dict[str, object] = {}

    class FakeClient:
        def build_request(
            self, request_method: str, url: str, **kwargs
        ) -> httpx.Request:
            captured["content"] = kwargs.get("content")
            return httpx.Request(request_method, url)

        async def send(self, request: httpx.Request, *, stream: bool) -> httpx.Response:
            return httpx.Response(200, content=b"ok", request=request)

    monkeypatch.setattr(session_port_proxy, "_client", FakeClient())

    response = await session_port_proxy._forward_http(
        _make_request(method=method, headers=headers), 3000, "api/items"
    )

    assert response.status_code == 200
    assert captured["content"] is not None


def _auth(user_id: str = "user-1") -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def test_target_url_strips_platform_token_and_keeps_other_query() -> None:
    url = session_port_proxy._target_url(
        3000,
        "assets/app.js",
        "token=secret&debug=1&empty=&debug=2",
    )

    assert url == "http://127.0.0.1:3000/assets/app.js?debug=1&empty=&debug=2"


def test_target_url_supports_root_path() -> None:
    assert session_port_proxy._target_url(3000, "", "") == "http://127.0.0.1:3000/"


def test_target_url_honors_explicit_scheme() -> None:
    assert (
        session_port_proxy._target_url(3000, "", "", scheme="https")
        == "https://127.0.0.1:3000/"
    )


@pytest.mark.parametrize(
    "url,expected",
    [
        ("http://127.0.0.1:3000/", "ws://127.0.0.1:3000/"),
        ("https://127.0.0.1:3000/", "wss://127.0.0.1:3000/"),
    ],
)
def test_as_websocket_url_matches_scheme(url: str, expected: str) -> None:
    assert session_port_proxy._as_websocket_url(url) == expected


def test_require_owned_sandbox_port_accepts_user_block(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = SimpleNamespace(
        get_session=lambda session_id: SimpleNamespace(
            id=session_id,
            user_id="user-1",
        )
    )
    pool = SimpleNamespace(
        list_user_block=lambda user_id: [
            SimpleNamespace(host_port=3000),
            SimpleNamespace(host_port=3001),
        ]
    )

    monkeypatch.setattr(session_port_proxy, "get_engine", lambda: engine)
    monkeypatch.setattr(session_port_proxy, "get_sandbox_port_pool", lambda: pool)
    monkeypatch.setattr(session_port_proxy, "_is_daemon_session", lambda _sid: False)

    session_port_proxy._require_owned_sandbox_port("session-1", 3000, _auth())


def test_require_owned_sandbox_port_rejects_other_user(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = SimpleNamespace(
        get_session=lambda session_id: SimpleNamespace(
            id=session_id,
            user_id="user-2",
        )
    )

    monkeypatch.setattr(session_port_proxy, "get_engine", lambda: engine)
    monkeypatch.setattr(session_port_proxy, "_is_daemon_session", lambda _sid: False)

    with pytest.raises(HTTPException) as exc_info:
        session_port_proxy._require_owned_sandbox_port("session-1", 3000, _auth())

    assert exc_info.value.status_code == 403


def test_require_owned_sandbox_port_rejects_port_outside_user_block(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = SimpleNamespace(
        get_session=lambda session_id: SimpleNamespace(
            id=session_id,
            user_id="user-1",
        )
    )
    pool = SimpleNamespace(
        list_user_block=lambda user_id: [SimpleNamespace(host_port=3001)]
    )

    monkeypatch.setattr(session_port_proxy, "get_engine", lambda: engine)
    monkeypatch.setattr(session_port_proxy, "get_sandbox_port_pool", lambda: pool)
    monkeypatch.setattr(session_port_proxy, "_is_daemon_session", lambda _sid: False)

    with pytest.raises(HTTPException) as exc_info:
        session_port_proxy._require_owned_sandbox_port("session-1", 3000, _auth())

    assert exc_info.value.status_code == 403


# --- 已发布应用域名代理 -------------------------------------------------------


@pytest.mark.parametrize(
    "service_url,expected",
    [
        ("http://127.0.0.1:25010/", ("http", 25010)),
        ("http://127.0.0.1:25010", ("http", 25010)),
        ("http://localhost:8000/app", ("http", 8000)),
        ("https://127.0.0.1:25010/", ("https", 25010)),
        ("", None),
        ("not-a-url", None),
        ("http://127.0.0.1/", None),
    ],
)
def test_scheme_and_port_from_service_url(
    service_url: str, expected: tuple[str, int] | None,
) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：这里只反解端口、丢掉了 scheme，
    导致健康检查声明过 https 的已发布应用，实际转发时永远被硬编码成 http，
    容器内部只认 TLS 时会直接握手失败（502）。"""
    assert session_port_proxy._scheme_and_port_from_service_url(service_url) == expected


def _stub_publish_service(app: dict | None) -> SimpleNamespace:
    async def _get(short_id: str) -> dict | None:
        return app

    return SimpleNamespace(get_published_app_for_proxy=_get)


@pytest.mark.asyncio
async def test_resolve_published_target_routes_by_trailing_short_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, str] = {}

    async def _get(short_id: str) -> dict:
        captured["short_id"] = short_id
        return {"service_url": "http://127.0.0.1:25010/", "status": "running"}

    monkeypatch.setattr(
        session_port_proxy,
        "get_publish_service",
        lambda: SimpleNamespace(get_published_app_for_proxy=_get),
    )

    # product_name 带连字符/中文转写都不影响,只取最后一段 short_id
    assert (
        await session_port_proxy._resolve_published_target("my-cool-app-k3m9x2ab")
        == ("http", 25010)
    )
    assert captured["short_id"] == "k3m9x2ab"


@pytest.mark.asyncio
async def test_resolve_published_target_handles_label_without_product_name(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        session_port_proxy,
        "get_publish_service",
        lambda: _stub_publish_service({"service_url": "http://127.0.0.1:25010/"}),
    )
    assert await session_port_proxy._resolve_published_target("k3m9x2ab") == ("http", 25010)


@pytest.mark.asyncio
async def test_resolve_published_target_carries_https_scheme(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：已发布应用的 service_url 可能是
    https（health_check.target 声明过 https 时），反解出来的 scheme 必须带着走，
    不能只留端口——否则实际转发永远被硬编码成 http，跟容器内部真实监听的协议
    对不上，直接握手失败。"""
    monkeypatch.setattr(
        session_port_proxy,
        "get_publish_service",
        lambda: _stub_publish_service({"service_url": "https://127.0.0.1:25010/"}),
    )
    assert await session_port_proxy._resolve_published_target("k3m9x2ab") == ("https", 25010)


@pytest.mark.asyncio
async def test_resolve_published_target_missing_app_is_404(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        session_port_proxy, "get_publish_service", lambda: _stub_publish_service(None)
    )
    with pytest.raises(HTTPException) as exc_info:
        await session_port_proxy._resolve_published_target("gone-abcd1234")
    assert exc_info.value.status_code == 404


@pytest.mark.asyncio
async def test_resolve_published_target_unparsable_url_is_502(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        session_port_proxy,
        "get_publish_service",
        lambda: _stub_publish_service({"service_url": "http://127.0.0.1/"}),
    )
    with pytest.raises(HTTPException) as exc_info:
        await session_port_proxy._resolve_published_target("app-abcd1234")
    assert exc_info.value.status_code == 502


@pytest.mark.asyncio
async def test_published_app_proxy_preserves_public_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, object] = {}

    async def _proxy_gate(request: Request, next_url: str):
        captured["next_url"] = next_url
        return session_port_proxy._AppVisitor(_auth(), False), None

    async def _resolve_published_target(label: str) -> tuple[str, int]:
        captured["label"] = label
        return "https", 25010

    async def _forward_http(
        request: Request,
        port: int,
        path: str,
        *,
        scheme: str = "http",
        preserve_public_host: bool = False,
        strip_authorization: bool = False,
    ) -> StreamingResponse:
        captured["port"] = port
        captured["scheme"] = scheme
        captured["path"] = path
        captured["preserve_public_host"] = preserve_public_host
        captured["strip_authorization"] = strip_authorization
        return StreamingResponse(iter([b"ok"]))

    monkeypatch.setattr(session_port_proxy, "_proxy_gate", _proxy_gate)
    monkeypatch.setattr(
        session_port_proxy, "_resolve_published_target", _resolve_published_target
    )
    monkeypatch.setattr(session_port_proxy, "_forward_http", _forward_http)

    request = _make_request(host="smart-terminal-l23g59ev.app.localhost")

    response = await session_port_proxy._proxy_published_app(
        request, "smart-terminal-l23g59ev", "dashboard"
    )

    assert response.status_code == 200
    assert captured["label"] == "smart-terminal-l23g59ev"
    assert captured["port"] == 25010
    # Codex review 指出：转发不能把 service_url 解析出的 scheme 丢在半路，
    # 已发布应用是 https 时必须原样带到 _forward_http。
    assert captured["scheme"] == "https"
    # 剥不剥 Authorization 由 gate 的判定结果决定，不能在转发这一层丢掉
    assert captured["strip_authorization"] is False
    # 剥不剥 Authorization 由 gate 的判定结果决定，不能在转发这一层丢掉
    assert captured["strip_authorization"] is False
    assert captured["path"] == "dashboard"
    assert captured["preserve_public_host"] is True


# --- 登录握手 / 未登录提示页 / 上游凭据剥除 ---------------------------------


def _patch_platform_cookies(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        session_port_proxy, "_auth_cookie_name", lambda: "blade_session"
    )
    monkeypatch.setattr(
        session_port_proxy, "_refresh_cookie_name", lambda: "blade_session_refresh"
    )


def test_strip_auth_cookie_removes_only_blade_cookie(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_platform_cookies(monkeypatch)
    header = "blade_session=jwt.abc; theme=dark; cart=42"
    stripped = session_port_proxy._strip_auth_cookie(header)
    assert "blade_session" not in stripped
    assert "theme=dark" in stripped
    assert "cart=42" in stripped


def test_request_headers_strips_blade_cookie_before_forwarding(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """上游 app 是不可信代码,绝不能收到我们种在子域上的会话 cookie。"""
    _patch_platform_cookies(monkeypatch)
    request = _make_request(headers={"cookie": "blade_session=jwt.abc; theme=dark"})
    fwd = session_port_proxy._request_headers(request)
    cookie = next((v for k, v in fwd.items() if k.lower() == "cookie"), "")
    assert "blade_session" not in cookie
    assert "theme=dark" in cookie


def test_request_headers_drops_cookie_header_when_only_blade_cookie(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_platform_cookies(monkeypatch)
    request = _make_request(headers={"cookie": "blade_session=jwt.abc"})
    fwd = session_port_proxy._request_headers(request)
    assert not any(k.lower() == "cookie" for k in fwd)


def test_strip_auth_cookie_removes_refresh_and_sdk_pat(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """判据是"名字属于平台",不是"是不是那条 access cookie"。

    refresh cookie 单独就能 POST /api/auth/refresh 换出全新 access token,而这条路
    走的是应用服务端 replay——没有 Origin、Host 是平台域名,app_domain_guard 的两条
    规则一条都拦不住。漏给应用等于漏了完整身份。
    """
    _patch_platform_cookies(monkeypatch)
    header = (
        "blade_session=jwt.abc; blade_session_refresh=r.abc; "
        f"{SDK_PAT_COOKIE_NAME}=sk-blade-v3-abc; theme=dark"
    )

    stripped = session_port_proxy._strip_auth_cookie(header)

    assert "blade_session=" not in stripped
    assert "blade_session_refresh" not in stripped
    assert SDK_PAT_COOKIE_NAME not in stripped
    assert stripped == "theme=dark"


def test_request_headers_drops_cookie_header_when_only_platform_cookies(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_platform_cookies(monkeypatch)
    request = _make_request(
        headers={"cookie": "blade_session=jwt.abc; blade_session_refresh=r.abc"}
    )

    fwd = session_port_proxy._request_headers(request)

    assert not any(k.lower() == "cookie" for k in fwd)


def test_websocket_headers_strip_platform_cookie_family(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """WebSocket 握手走的是另一条组头路径,同样不能把平台凭据递给应用。"""
    _patch_platform_cookies(monkeypatch)
    websocket = _make_websocket(
        headers={
            "cookie": "blade_session=jwt.abc; blade_session_refresh=r.abc; theme=dark",
        }
    )

    fwd = session_port_proxy._websocket_headers(websocket)

    cookie = next((v for k, v in fwd.items() if k.lower() == "cookie"), "")
    assert cookie == "theme=dark"


def test_response_set_cookie_cannot_plant_platform_refresh_cookie(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """反方向:应用不能在这个子域上种下它自己控制的 refresh token(会话固定)。"""
    _patch_platform_cookies(monkeypatch)

    assert session_port_proxy._is_platform_set_cookie("blade_session=x; Path=/")
    assert session_port_proxy._is_platform_set_cookie(
        "blade_session_refresh=attacker; Path=/; HttpOnly"
    )
    assert session_port_proxy._is_platform_set_cookie(f"{SDK_PAT_COOKIE_NAME}=x; Path=/")
    assert not session_port_proxy._is_platform_set_cookie("theme=dark; Path=/")


@pytest.mark.asyncio
@pytest.mark.parametrize("platform_bearer", [True, False], ids=["platform", "app"])
async def test_sandbox_proxy_propagates_strip_flag(
    monkeypatch: pytest.MonkeyPatch, platform_bearer: bool
) -> None:
    """gate 判出来的归属必须传到转发那一层,否则剥不剥就成了摆设。"""
    captured: dict[str, object] = {}

    async def _gate(request: Request, next_url: str):
        return session_port_proxy._AppVisitor(_auth(), platform_bearer), None

    async def _forward_http(request, port, path, *, strip_authorization=False, **_kw):
        captured["strip_authorization"] = strip_authorization
        return StreamingResponse(iter([b"ok"]))

    monkeypatch.setattr(session_port_proxy, "_proxy_gate", _gate)
    monkeypatch.setattr(session_port_proxy, "_require_owned_sandbox_port", lambda *a: None)
    monkeypatch.setattr(session_port_proxy, "_forward_http", _forward_http)

    await session_port_proxy._proxy_sandbox(_make_request(), "session-1", 3000, "")

    assert captured["strip_authorization"] is platform_bearer



def test_request_headers_strips_authorization_only_when_platform_owned(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """平台自己的 Bearer 要剥,应用自己的要原样转发。"""
    _patch_platform_cookies(monkeypatch)
    request = _make_request(headers={"authorization": "Bearer platform.token"})

    kept = session_port_proxy._request_headers(request)
    stripped = session_port_proxy._request_headers(request, strip_authorization=True)

    assert kept["authorization"] == "Bearer platform.token"
    assert not any(k.lower() == "authorization" for k in stripped)


def test_websocket_headers_strip_authorization_when_platform_owned(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """WebSocket 握手这条另一路组头同样要剥。"""
    _patch_platform_cookies(monkeypatch)
    websocket = _make_websocket(headers={"authorization": "Bearer platform.token"})

    kept = session_port_proxy._websocket_headers(websocket)
    stripped = session_port_proxy._websocket_headers(
        websocket, strip_authorization=True
    )

    assert kept["authorization"] == "Bearer platform.token"
    assert not any(k.lower() == "authorization" for k in stripped)


@pytest.mark.asyncio
async def test_app_visitor_leaves_non_bearer_authorization_to_the_app(
    auth_harness, tmp_path
) -> None:
    """``Basic`` 之类 SDK 根本不当凭据,平台不能把它认成自己的然后剥掉。"""
    cookie_token = auth_harness.issue_token(
        sub="cookie-user", preferred_username="cookie-user"
    )
    auth_setup_module.init_auth(UserDB(tmp_path / "app-visitor-basic.db"))
    request = _make_request(
        headers={
            "authorization": "Basic dXNlcjpwYXNz",
            "cookie": f"blade_token={cookie_token}",
        }
    )

    visitor = await session_port_proxy._authenticate_app_visitor(request)

    assert visitor.auth.user_id == "cookie-user"
    assert visitor.platform_bearer is False


def test_request_headers_preserves_public_host_only_when_requested() -> None:
    request = _make_request(host="smart-terminal-l23g59ev.app.localhost")

    default = session_port_proxy._request_headers(request)
    preserved = session_port_proxy._request_headers(request, preserve_public_host=True)

    assert "host" not in {key.lower(): value for key, value in default.items()}
    assert preserved["host"] == "smart-terminal-l23g59ev.app.localhost"
    assert preserved["x-forwarded-host"] == "smart-terminal-l23g59ev.app.localhost"


def test_request_headers_share_hop_by_hop_filter() -> None:
    request = _make_request(
        headers={"connection": "keep-alive", "te": "trailers", "x-request-id": "abc"}
    )
    forwarded = session_port_proxy._request_headers(request)
    assert "connection" not in forwarded
    assert "te" not in forwarded
    assert forwarded["x-request-id"] == "abc"


def test_response_headers_strip_platform_set_cookie(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_platform_cookies(monkeypatch)
    upstream_headers = httpx.Headers(
        [
            ("content-type", "text/plain"),
            ("set-cookie", "theme=dark; Path=/"),
            ("set-cookie", "blade_session=bad; Path=/"),
            ("set-cookie", "cart=42; Path=/"),
            ("set-cookie", "sid=x; Domain=example.com; Path=/"),
            ("set-cookie", "sid2=y; Path=/; domain=.example.com"),
        ]
    )

    response = StreamingResponse(
        iter([b"ok"]),
        headers=session_port_proxy._response_headers_for_app_proxy(upstream_headers),
    )
    session_port_proxy._append_app_set_cookie_headers(response, upstream_headers)

    set_cookies = [
        value.decode("latin-1")
        for key, value in response.raw_headers
        if key.lower() == b"set-cookie"
    ]
    assert set_cookies == ["theme=dark; Path=/", "cart=42; Path=/"]
    assert response.headers["content-type"] == "text/plain"


def test_external_url_rebuilds_subdomain_address_from_host_and_path() -> None:
    """nginx 把外部路径重写成了 /app-proxy/... ,登录回跳地址要用 Host 头 + 原始 app
    路径还原,不能用 request.url.path。token 从回跳地址里剥掉。"""
    request = _make_request(
        path="/app-proxy/my-app-k3m9x2ab/dash",
        query="token=secret&tab=2",
        headers={
            "host": "my-app-k3m9x2ab.app.localhost:81",
            "x-forwarded-proto": "http",
        },
    )
    assert (
        session_port_proxy._external_url(request, "dash")
        == "http://my-app-k3m9x2ab.app.localhost:81/dash?tab=2"
    )


def test_login_challenge_shows_page_with_login_button_for_browser() -> None:
    """非 app 域名未授权时,给带「授权」按钮的提示页。"""
    request = _make_request(host="agent.ba.test", headers={"accept": "text/html"})
    resp = session_port_proxy._login_challenge(request, "http://agent.ba.test/dash")
    assert resp.status_code == 401
    assert resp.media_type == "text/html"
    body = resp.body.decode()
    assert "在当前浏览器访问此页面需要授权" in body
    assert "授权一次后即可访问该应用。" in body
    # 按钮指向 SDK 登录端点,next 被 URL 编码
    assert 'id="login-link" href="/api/auth/login?next=' in body
    assert "&blade_login=1" in body
    assert "window.location.replace" not in body
    assert "%3A" in body and "%2F" in body
    assert ">授权</a>" in body


def test_login_challenge_auto_triggers_login_once_for_app_subdomain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.ba.test")
    request = _make_request(
        host="21000-2026-0820-0853-ghto0vmq-test.app.ba.test",
        headers={"accept": "text/html"},
    )

    resp = session_port_proxy._login_challenge(
        request,
        "http://21000-2026-0820-0853-ghto0vmq-test.app.ba.test/",
    )

    assert resp.status_code == 401
    body = resp.body.decode()
    assert 'id="login-link" href="/api/auth/login?next=' in body
    frame_branch = (
        "if(window.self!==window.top){link.target='_blank';link.rel='noopener';return;}"
    )
    assert frame_branch in body
    assert body.index(frame_branch) < body.index("sessionStorage.setItem(key,'1')")
    assert "sessionStorage.setItem(key,'1')" in body
    assert "window.location.replace(link.href)" in body
    assert "frame.src" not in body
    assert "http%3A%2F%2F21000-2026-0820-0853-ghto0vmq-test.app.ba.test%2F" in body


def test_login_challenge_preserves_external_port_in_relative_login_next(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost:81")
    request = _make_request(
        host="my-app-k3m9x2ab.app.localhost:81",
        headers={"accept": "text/html"},
    )

    resp = session_port_proxy._login_challenge(
        request, "http://my-app-k3m9x2ab.app.localhost:81/dash"
    )

    assert resp.status_code == 401
    body = resp.body.decode()
    assert 'id="login-link" href="/api/auth/login?next=' in body
    assert "window.location.replace(link.href)" in body
    assert "frame.src" not in body
    assert "http%3A%2F%2Fmy-app-k3m9x2ab.app.localhost%3A81%2Fdash" in body


def test_login_challenge_keeps_relative_login_for_non_app_host() -> None:
    request = _make_request(host="agent.ba.test", headers={"accept": "text/html"})

    resp = session_port_proxy._login_challenge(request, "http://agent.ba.test/")

    body = resp.body.decode()
    assert 'id="login-link" href="/api/auth/login?next=' in body
    assert "window.location.replace" not in body


def test_login_challenge_does_not_redirect_apps_domain() -> None:
    request = _make_request(host="foo.apps.ba.test", headers={"accept": "text/html"})

    resp = session_port_proxy._login_challenge(request, "http://foo.apps.ba.test/")

    assert resp.status_code == 401
    body = resp.body.decode()
    assert 'id="login-link" href="/api/auth/login?next=' in body
    assert "window.location.replace" not in body


def test_login_challenge_401_for_non_browser() -> None:
    request = _make_request(headers={"accept": "application/json"})
    with pytest.raises(HTTPException) as exc_info:
        session_port_proxy._login_challenge(request, "http://x/")
    assert exc_info.value.status_code == 401


def test_friendly_error_html_for_browser() -> None:
    request = _make_request(headers={"accept": "text/html"})
    resp = session_port_proxy._friendly_error(
        request, 502, "应用暂时无法访问", "服务可能还没启动。"
    )
    assert resp.status_code == 502
    assert resp.media_type == "text/html"
    body = resp.body.decode()
    assert "应用暂时无法访问" in body
    assert "服务可能还没启动。" in body


def test_friendly_error_plain_text_for_non_browser() -> None:
    request = _make_request(headers={"accept": "application/json"})
    resp = session_port_proxy._friendly_error(
        request, 502, "应用暂时无法访问", "服务可能还没启动。"
    )
    assert resp.status_code == 502
    # 非浏览器不塞 HTML,给精简文本
    assert resp.body.decode() == "服务可能还没启动。"


def _patch_gate_auth(monkeypatch: pytest.MonkeyPatch, *, ok: bool) -> None:
    async def _auth(_request, **_kwargs):
        if not ok:
            raise HTTPException(401, "Unauthorized")
        return AuthenticatedUser(
            user_id="u1", username="u1", avatar_url=None, token="jwt.user"
        )

    monkeypatch.setattr(session_port_proxy, "authenticate_request", _auth)
    _patch_platform_cookies(monkeypatch)


@pytest.mark.asyncio
async def test_proxy_gate_passes_through_when_authed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_gate_auth(monkeypatch, ok=True)
    request = _make_request(headers={"cookie": "blade_session=jwt.user"})
    visitor, challenge = await session_port_proxy._proxy_gate(request, "http://x/dash")
    assert challenge is None
    assert visitor is not None and visitor.auth.user_id == "u1"
    # 没带 Authorization，转发时没什么要剥的
    assert visitor.platform_bearer is False


def _capture_gate_auth(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, bool]]:
    """记录每一次 authenticate_request 调用的参数（回落会调两次）。"""
    calls: list[dict[str, bool]] = []

    async def _auth(_request, *, allow_query_token=False, ignore_bearer_header=False):
        calls.append(
            {
                "allow_query_token": allow_query_token,
                "ignore_bearer_header": ignore_bearer_header,
            }
        )
        return AuthenticatedUser(
            user_id="u1", username="u1", avatar_url=None, token="jwt.user"
        )

    monkeypatch.setattr(session_port_proxy, "authenticate_request", _auth)
    return calls


def _patch_scripted_auth(
    monkeypatch: pytest.MonkeyPatch, outcomes: list[object]
) -> list[bool]:
    """按顺序返回/抛出 outcomes 里的东西,并记录每次调用的 ignore_bearer_header。"""
    seen: list[bool] = []

    async def _auth(_request, *, allow_query_token=False, ignore_bearer_header=False):
        seen.append(ignore_bearer_header)
        outcome = outcomes[len(seen) - 1]
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    monkeypatch.setattr(session_port_proxy, "authenticate_request", _auth)
    return seen


@pytest.mark.asyncio
async def test_proxy_gate_does_not_accept_query_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = _capture_gate_auth(monkeypatch)
    request = _make_request(query="token=jwt.user")

    visitor, challenge = await session_port_proxy._proxy_gate(request, "http://x/dash")

    assert challenge is None
    assert visitor is not None
    assert all(call["allow_query_token"] is False for call in calls)


@pytest.mark.asyncio
async def test_proxy_gate_keeps_platform_bearer_working(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """脚本 / SDK 接入方手上只有 sk-blade-* PAT 或平台 JWT,没有浏览器 cookie。

    这类调用方靠 Authorization 访问已发布应用,不能因为"这个头可能属于应用"就被挡死。
    """
    platform_user = AuthenticatedUser(
        user_id="pat-user", username="pat-user", avatar_url=None, token="sk-blade-v3-x"
    )
    seen = _patch_scripted_auth(monkeypatch, [platform_user])
    request = _make_request(headers={"authorization": "Bearer sk-blade-v3-x"})

    visitor, challenge = await session_port_proxy._proxy_gate(request, "http://x/dash")

    assert challenge is None
    assert visitor is not None and visitor.auth.user_id == "pat-user"
    # 验得过就到此为止,不该再回落一次
    assert seen == [False]
    # 这条 Bearer 是平台自己的,转发给应用前必须剥掉
    assert visitor.platform_bearer is True


@pytest.mark.asyncio
async def test_proxy_gate_falls_back_to_cookie_when_bearer_is_the_apps(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """PocketBase 之类的应用每个请求都带自己的 Bearer,它验不过平台是正常的。

    此时该认 cookie,而不是整站 401——这是线上那个 bug。
    """
    cookie_user = AuthenticatedUser(
        user_id="cookie-user", username="cookie-user", avatar_url=None, token="jwt.user"
    )
    seen = _patch_scripted_auth(
        monkeypatch, [HTTPException(401, "Unauthorized"), cookie_user]
    )
    request = _make_request(
        headers={
            "authorization": "Bearer pocketbase.app.token",
            "cookie": "blade_session=jwt.user",
        }
    )

    visitor, challenge = await session_port_proxy._proxy_gate(request, "http://x/dash")

    assert challenge is None
    assert visitor is not None and visitor.auth.user_id == "cookie-user"
    assert seen == [False, True]
    # 这条 Bearer 是应用的,原样转发,不能剥
    assert visitor.platform_bearer is False


@pytest.mark.asyncio
async def test_proxy_gate_does_not_fall_back_on_non_401(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """JWKS 不可用之类的 503 必须原样抛出,不能被当成"这是应用的 token"掩盖掉。"""
    seen = _patch_scripted_auth(monkeypatch, [HTTPException(503, "JWKS unavailable")])
    request = _make_request(headers={"authorization": "Bearer whatever"})

    with pytest.raises(HTTPException) as exc_info:
        await session_port_proxy._proxy_gate(request, "http://x/dash")

    assert exc_info.value.status_code == 503
    assert seen == [False]


@pytest.mark.asyncio
async def test_proxy_gate_does_not_retry_without_authorization_header(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """没带 Authorization 的请求本来就只有 cookie 一条路,不该白跑第二次。"""
    seen = _patch_scripted_auth(monkeypatch, [HTTPException(401, "Unauthorized")])
    request = _make_request(headers={"accept": "text/html"})

    visitor, challenge = await session_port_proxy._proxy_gate(request, "http://x/dash")

    assert visitor is None
    assert challenge is not None and challenge.status_code == 401
    assert seen == [False]


@pytest.mark.asyncio
async def test_app_visitor_accepts_real_platform_bearer_without_cookie(
    auth_harness, tmp_path
) -> None:
    """真 SDK 校验器下的回归护栏:平台凭据走 Authorization、手上没有 cookie 也必须通。

    上一版把这条路整个关掉过,mock 掉 authenticate_request 是看不出来的。
    """
    token = auth_harness.issue_token(sub="pat-user", preferred_username="pat-user")
    auth_setup_module.init_auth(UserDB(tmp_path / "app-visitor-bearer.db"))
    request = _make_request(headers={"authorization": f"Bearer {token}"})

    visitor = await session_port_proxy._authenticate_app_visitor(request)

    assert visitor.auth.user_id == "pat-user"
    assert visitor.platform_bearer is True


@pytest.mark.asyncio
async def test_app_visitor_falls_back_to_real_cookie(auth_harness, tmp_path) -> None:
    """真 SDK 校验器下:应用自己的 Bearer 验不过时,认 cookie 那个身份。"""
    cookie_token = auth_harness.issue_token(
        sub="cookie-user", preferred_username="cookie-user"
    )
    auth_setup_module.init_auth(UserDB(tmp_path / "app-visitor-cookie.db"))
    request = _make_request(
        headers={
            "authorization": "Bearer pocketbase.app.token",
            "cookie": f"blade_token={cookie_token}",
        }
    )

    visitor = await session_port_proxy._authenticate_app_visitor(request)

    assert visitor.auth.user_id == "cookie-user"
    assert visitor.platform_bearer is False


class _FakeWebSocket:
    """只够跑到鉴权那一步的替身:握手失败时 handler 只会 close。"""

    def __init__(self) -> None:
        self.closed: tuple[int, str] | None = None

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.closed = (code, reason)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "call",
    [
        pytest.param(
            lambda ws: session_port_proxy._proxy_websocket(ws, "session-1", 3000, ""),
            id="sandbox-port",
        ),
        pytest.param(
            lambda ws: session_port_proxy._proxy_published_app_websocket(ws, "app-x", ""),
            id="published-app",
        ),
    ],
)
async def test_proxy_websockets_use_app_visitor_gate(
    monkeypatch: pytest.MonkeyPatch, call
) -> None:
    """两条 WebSocket 入口跟 HTTP 走同一个鉴权口子,别再各写一份。"""
    seen: list[object] = []

    async def _visitor(connection):
        seen.append(connection)
        raise HTTPException(401, "Unauthorized")

    monkeypatch.setattr(session_port_proxy, "_authenticate_app_visitor", _visitor)
    websocket = _FakeWebSocket()

    await call(websocket)

    assert seen == [websocket]
    assert websocket.closed == (1008, "Unauthorized")


@pytest.mark.asyncio
async def test_proxy_gate_browser_unauth_shows_login_page(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_gate_auth(monkeypatch, ok=False)
    request = _make_request(host="agent.ba.test", headers={"accept": "text/html"})
    auth, challenge = await session_port_proxy._proxy_gate(
        request, "http://x.app.localhost:81/dash"
    )
    assert auth is None
    assert challenge is not None and challenge.status_code == 401
    body = challenge.body.decode()
    assert "在当前浏览器访问此页面需要授权" in body
    assert 'href="/api/auth/login?next=' in body


@pytest.mark.asyncio
async def test_proxy_gate_browser_unauth_keeps_app_subdomain_login_relative(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_gate_auth(monkeypatch, ok=False)
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.ba.test")
    request = _make_request(
        host="21000-session-test.app.ba.test", headers={"accept": "text/html"}
    )
    auth, challenge = await session_port_proxy._proxy_gate(
        request, "http://21000-session-test.app.ba.test/"
    )
    assert auth is None
    assert challenge is not None and challenge.status_code == 401
    body = challenge.body.decode()
    assert 'id="login-link" href="/api/auth/login?next=' in body
    assert "window.location.replace(link.href)" in body
    assert "frame.src" not in body
    assert "http%3A%2F%2F21000-session-test.app.ba.test%2F" in body


@pytest.mark.asyncio
async def test_proxy_gate_api_unauth_raises_401(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_gate_auth(monkeypatch, ok=False)
    request = _make_request(headers={"accept": "application/json"})
    with pytest.raises(HTTPException) as exc_info:
        await session_port_proxy._proxy_gate(request, "http://x/")
    assert exc_info.value.status_code == 401


def test_login_challenge_treats_published_domain_as_app_subdomain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 发布域和预览域分开配置时,发布域下的子域同样按"应用页面"处理(自动触发登录)
    monkeypatch.setenv("BLADE_APP_DOMAIN", "apps.example.com")
    monkeypatch.setenv("BLADE_PUBLISHED_APP_DOMAIN", "https://example.site")
    request = _make_request(
        host="my-app-k3m9x2ab.example.site", headers={"accept": "text/html"}
    )
    resp = session_port_proxy._login_challenge(request, "https://my-app-k3m9x2ab.example.site/")
    assert "window.location.replace(link.href)" in resp.body.decode()


@pytest.mark.asyncio
@pytest.mark.parametrize("transport", ["http", "websocket"])
@pytest.mark.parametrize("kind", ["legacy", "revoked-v3"])
async def test_platform_key_rejection_never_switches_to_cookie(
    auth_harness, monkeypatch, tmp_path, transport, kind,
) -> None:
    from blade_agent.server import deps
    from blade_agent.server.api_keys import ApiKeyStore

    path = tmp_path / "users.db"
    database = UserDB(path)
    store = ApiKeyStore(path)
    auth_setup_module.init_auth(database)
    monkeypatch.setattr(deps, "get_api_key_store", lambda: store)
    user = database.ensure_casdoor_user("token-user", "token-user")
    token = "sk-blade-old-user-key" if kind == "legacy" else "sk-blade-v3-revoked-user-key"
    record, _ = store.create_with_plaintext(user.id, "fixture", token)
    if kind == "revoked-v3":
        store.revoke(user.id, record.id)
    cookie = auth_harness.issue_token(sub="cookie-user", preferred_username="cookie-user")
    make_connection = _make_request if transport == "http" else _make_websocket
    connection = make_connection(headers={
        "authorization": "Bearer " + token,
        "cookie": f"{auth_harness.config.cookie.name}={cookie}",
    })

    with pytest.raises(HTTPException) as error:
        await session_port_proxy._authenticate_app_visitor(connection)

    assert error.value.status_code == 401
    assert not error.value.headers  # Explicit key failure must not clear the other identity.
    assert database.get_by_id("cookie-user") is None


@pytest.mark.asyncio
@pytest.mark.parametrize("transport", ["http", "websocket"])
@pytest.mark.parametrize("scheme", ["Bearer ", "Bearer\t", " bEaReR \t "])
async def test_platform_bearer_whitespace_is_recognized_and_stripped(
    auth_harness, tmp_path, transport, scheme,
) -> None:
    auth_setup_module.init_auth(UserDB(tmp_path / "users.db"))
    token = auth_harness.issue_token(sub="platform-user", preferred_username="platform-user")
    make_connection = _make_request if transport == "http" else _make_websocket
    connection = make_connection(headers={"authorization": scheme + token})

    visitor = await session_port_proxy._authenticate_app_visitor(connection)
    build_headers = session_port_proxy._request_headers if transport == "http" else session_port_proxy._websocket_headers
    forwarded = build_headers(connection, strip_authorization=visitor.platform_bearer)

    assert visitor.auth.user_id == "platform-user"
    assert visitor.platform_bearer is True
    assert "authorization" not in {key.lower() for key in forwarded}


@pytest.mark.asyncio
@pytest.mark.parametrize("transport", ["http", "websocket"])
@pytest.mark.parametrize("application_header", ["Bearer pocketbase.app.token", "Bearer\tpocketbase.app.token", "Basic dXNlcjpwYXNz"])
async def test_application_credentials_keep_cookie_identity_and_are_forwarded(
    auth_harness, tmp_path, transport, application_header,
) -> None:
    auth_setup_module.init_auth(UserDB(tmp_path / "users.db"))
    cookie = auth_harness.issue_token(sub="cookie-user", preferred_username="cookie-user")
    make_connection = _make_request if transport == "http" else _make_websocket
    connection = make_connection(headers={
        "authorization": application_header,
        "cookie": f"{auth_harness.config.cookie.name}={cookie}",
    })

    visitor = await session_port_proxy._authenticate_app_visitor(connection)
    build_headers = session_port_proxy._request_headers if transport == "http" else session_port_proxy._websocket_headers
    forwarded = build_headers(connection, strip_authorization=visitor.platform_bearer)

    assert visitor.auth.user_id == "cookie-user"
    assert visitor.platform_bearer is False
    assert forwarded["authorization"] == application_header
    assert "cookie" not in forwarded
