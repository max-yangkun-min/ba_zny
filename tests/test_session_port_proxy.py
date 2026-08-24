from __future__ import annotations

from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi import HTTPException
from starlette.responses import StreamingResponse
from starlette.requests import Request

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import session_port_proxy


def _make_request(
    *,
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
        "method": "GET",
        "scheme": scheme,
        "path": path,
        "raw_path": path.encode(),
        "query_string": query.encode(),
        "headers": raw,
        "server": (host, 80),
        "client": ("1.2.3.4", 0),
        "session": {},
    }
    return Request(scope)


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
        ("http://127.0.0.1:25010/", 25010),
        ("http://127.0.0.1:25010", 25010),
        ("http://localhost:8000/app", 8000),
        ("", None),
        ("not-a-url", None),
        ("http://127.0.0.1/", None),
    ],
)
def test_port_from_service_url(service_url: str, expected: int | None) -> None:
    assert session_port_proxy._port_from_service_url(service_url) == expected


def _stub_publish_service(app: dict | None) -> SimpleNamespace:
    async def _get(short_id: str) -> dict | None:
        return app

    return SimpleNamespace(get_published_app_for_proxy=_get)


@pytest.mark.asyncio
async def test_resolve_published_port_routes_by_trailing_short_id(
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
        await session_port_proxy._resolve_published_port("my-cool-app-k3m9x2ab")
        == 25010
    )
    assert captured["short_id"] == "k3m9x2ab"


@pytest.mark.asyncio
async def test_resolve_published_port_handles_label_without_product_name(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        session_port_proxy,
        "get_publish_service",
        lambda: _stub_publish_service({"service_url": "http://127.0.0.1:25010/"}),
    )
    assert await session_port_proxy._resolve_published_port("k3m9x2ab") == 25010


@pytest.mark.asyncio
async def test_resolve_published_port_missing_app_is_404(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        session_port_proxy, "get_publish_service", lambda: _stub_publish_service(None)
    )
    with pytest.raises(HTTPException) as exc_info:
        await session_port_proxy._resolve_published_port("gone-abcd1234")
    assert exc_info.value.status_code == 404


@pytest.mark.asyncio
async def test_resolve_published_port_unparsable_url_is_502(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        session_port_proxy,
        "get_publish_service",
        lambda: _stub_publish_service({"service_url": "http://127.0.0.1/"}),
    )
    with pytest.raises(HTTPException) as exc_info:
        await session_port_proxy._resolve_published_port("app-abcd1234")
    assert exc_info.value.status_code == 502


@pytest.mark.asyncio
async def test_published_app_proxy_preserves_public_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, object] = {}

    async def _proxy_gate(request: Request, next_url: str):
        captured["next_url"] = next_url
        return _auth(), None

    async def _resolve_published_port(label: str) -> int:
        captured["label"] = label
        return 25010

    async def _forward_http(
        request: Request,
        port: int,
        path: str,
        *,
        preserve_public_host: bool = False,
    ) -> StreamingResponse:
        captured["port"] = port
        captured["path"] = path
        captured["preserve_public_host"] = preserve_public_host
        return StreamingResponse(iter([b"ok"]))

    monkeypatch.setattr(session_port_proxy, "_proxy_gate", _proxy_gate)
    monkeypatch.setattr(
        session_port_proxy, "_resolve_published_port", _resolve_published_port
    )
    monkeypatch.setattr(session_port_proxy, "_forward_http", _forward_http)

    request = _make_request(host="smart-terminal-l23g59ev.app.localhost")

    response = await session_port_proxy._proxy_published_app(
        request, "smart-terminal-l23g59ev", "dashboard"
    )

    assert response.status_code == 200
    assert captured["label"] == "smart-terminal-l23g59ev"
    assert captured["port"] == 25010
    assert captured["path"] == "dashboard"
    assert captured["preserve_public_host"] is True


# --- 登录握手 / 未登录提示页 / 上游凭据剥除 ---------------------------------


def test_strip_auth_cookie_removes_only_blade_cookie(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        session_port_proxy, "_auth_cookie_name", lambda: "blade_session"
    )
    header = "blade_session=jwt.abc; theme=dark; cart=42"
    stripped = session_port_proxy._strip_auth_cookie(header)
    assert "blade_session" not in stripped
    assert "theme=dark" in stripped
    assert "cart=42" in stripped


def test_strip_auth_cookie_removes_access_and_refresh_cookies(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        session_port_proxy,
        "_auth_cookie_names",
        lambda: {"blade_session", "blade_refresh"},
    )
    header = "blade_session=jwt.abc; blade_refresh=refresh.abc; theme=dark"
    stripped = session_port_proxy._strip_auth_cookie(header)
    assert "blade_session" not in stripped
    assert "blade_refresh" not in stripped
    assert stripped == "theme=dark"


def test_request_headers_strips_blade_cookie_before_forwarding(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """上游 app 是不可信代码,绝不能收到我们种在子域上的会话 cookie。"""
    monkeypatch.setattr(
        session_port_proxy, "_auth_cookie_name", lambda: "blade_session"
    )
    request = _make_request(headers={"cookie": "blade_session=jwt.abc; theme=dark"})
    fwd = session_port_proxy._request_headers(request)
    cookie = next((v for k, v in fwd.items() if k.lower() == "cookie"), "")
    assert "blade_session" not in cookie
    assert "theme=dark" in cookie


def test_request_headers_drops_cookie_header_when_only_blade_cookie(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        session_port_proxy, "_auth_cookie_name", lambda: "blade_session"
    )
    request = _make_request(headers={"cookie": "blade_session=jwt.abc"})
    fwd = session_port_proxy._request_headers(request)
    assert not any(k.lower() == "cookie" for k in fwd)


def test_request_headers_preserves_public_host_only_when_requested() -> None:
    request = _make_request(host="smart-terminal-l23g59ev.app.localhost")

    default = session_port_proxy._request_headers(request)
    preserved = session_port_proxy._request_headers(request, preserve_public_host=True)

    assert "host" not in {key.lower(): value for key, value in default.items()}
    assert preserved["host"] == "smart-terminal-l23g59ev.app.localhost"
    assert preserved["x-forwarded-host"] == "smart-terminal-l23g59ev.app.localhost"


def test_response_headers_strip_platform_set_cookie(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        session_port_proxy,
        "_auth_cookie_names",
        lambda: {"blade_session", "blade_refresh"},
    )
    upstream_headers = httpx.Headers(
        [
            ("content-type", "text/plain"),
            ("set-cookie", "theme=dark; Path=/"),
            ("set-cookie", "blade_session=bad; Path=/"),
            ("set-cookie", "blade_refresh=bad; Path=/"),
            ("set-cookie", "cart=42; Path=/"),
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
    """非 app 域名未登录时,给带「登录」按钮的提示页。"""
    request = _make_request(host="agent.ba.test", headers={"accept": "text/html"})
    resp = session_port_proxy._login_challenge(request, "http://agent.ba.test/dash")
    assert resp.status_code == 401
    assert resp.media_type == "text/html"
    body = resp.body.decode()
    assert "访问此页面需要授权" in body
    # 按钮指向 SDK 登录端点,next 被 URL 编码
    assert 'id="login-link" href="/api/auth/login?next=' in body
    assert "window.location.replace" not in body
    assert "%3A" in body and "%2F" in body
    assert ">点击授权</a>" in body


def test_login_challenge_auto_triggers_parent_domain_broker_for_app_subdomain(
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
    assert 'id="login-link" href="http://app.ba.test/?redirect=' in body
    assert "document.addEventListener('DOMContentLoaded'" in body
    assert "if(!link){if(tries++<5)window.setTimeout(go,50);return;}" in body
    assert "window.self!==window.top" in body
    assert "link.target='_blank'" in body
    assert "window.location.replace(link.href)" in body
    assert "frame.src" not in body
    assert "http%3A%2F%2F21000-2026-0820-0853-ghto0vmq-test.app.ba.test%2F" in body


def test_login_challenge_preserves_external_port_in_relative_login_next() -> None:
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
    assert "window.location.replace(link.href)" not in body
    assert "frame.src" not in body
    assert "http%3A%2F%2Fmy-app-k3m9x2ab.app.localhost%3A81%2Fdash" in body


def test_login_challenge_uses_parent_domain_port_for_app_broker(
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

    body = resp.body.decode()
    assert 'id="login-link" href="http://app.localhost:81/?redirect=' in body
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
    async def _auth(_request, *, allow_query_token=False):
        if not ok:
            raise HTTPException(401, "Unauthorized")
        return AuthenticatedUser(
            user_id="u1", username="u1", avatar_url=None, token="jwt.user"
        )

    monkeypatch.setattr(session_port_proxy, "authenticate_request", _auth)
    monkeypatch.setattr(
        session_port_proxy, "_auth_cookie_name", lambda: "blade_session"
    )


@pytest.mark.asyncio
async def test_proxy_gate_passes_through_when_authed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_gate_auth(monkeypatch, ok=True)
    request = _make_request(headers={"cookie": "blade_session=jwt.user"})
    auth, challenge = await session_port_proxy._proxy_gate(request, "http://x/dash")
    assert challenge is None
    assert auth is not None and auth.user_id == "u1"


@pytest.mark.asyncio
async def test_proxy_gate_does_not_accept_query_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, bool] = {}

    async def _auth(_request, *, allow_query_token=False):
        captured["allow_query_token"] = allow_query_token
        return AuthenticatedUser(
            user_id="u1", username="u1", avatar_url=None, token="jwt.user"
        )

    monkeypatch.setattr(session_port_proxy, "authenticate_request", _auth)
    request = _make_request(query="token=jwt.user")

    auth, challenge = await session_port_proxy._proxy_gate(request, "http://x/dash")

    assert challenge is None
    assert auth is not None
    assert captured["allow_query_token"] is False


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
    assert "访问此页面需要授权" in body
    assert 'href="/api/auth/login?next=' in body


@pytest.mark.asyncio
async def test_proxy_gate_browser_unauth_keeps_app_subdomain_login_relative(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.ba.test")
    _patch_gate_auth(monkeypatch, ok=False)
    request = _make_request(
        host="21000-session-test.app.ba.test", headers={"accept": "text/html"}
    )
    auth, challenge = await session_port_proxy._proxy_gate(
        request, "http://21000-session-test.app.ba.test/"
    )
    assert auth is None
    assert challenge is not None and challenge.status_code == 401
    body = challenge.body.decode()
    assert 'id="login-link" href="http://app.ba.test/?redirect=' in body
    assert "window.location.replace(link.href)" in body
    assert "frame.src" not in body
    assert "http%3A%2F%2F21000-session-test.app.ba.test%2F" in body


@pytest.mark.asyncio
async def test_app_auth_root_redirects_to_sdk_login_when_parent_not_authed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.ba.test")

    async def _auth(_request, *, allow_query_token=False):
        raise HTTPException(401, "Unauthorized")

    monkeypatch.setattr(session_port_proxy, "authenticate_request", _auth)
    request = _make_request(
        path="/",
        query="redirect=http%3A%2F%2F21000-session-test.app.ba.test%2Fdash",
        host="app.ba.test",
    )

    response = await session_port_proxy.app_auth_root(
        request,
        "http://21000-session-test.app.ba.test/dash",
    )

    assert response.status_code == 302
    parsed = urlsplit(response.headers["location"])
    assert parsed.path == "/api/auth/login"
    query = parse_qs(parsed.query)
    assert query["next"] == [
        "http://app.ba.test/?redirect=http%3A%2F%2F21000-session-test.app.ba.test%2Fdash"
    ]


@pytest.mark.asyncio
async def test_app_auth_root_existing_session_sets_parent_domain_cookie_and_returns_to_app(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.ba.test")

    async def _auth(_request, *, allow_query_token=False):
        return AuthenticatedUser(
            user_id="u1",
            username="u1",
            avatar_url=None,
            token="jwt.user",
        )

    monkeypatch.setattr(session_port_proxy, "authenticate_request", _auth)
    monkeypatch.setattr(
        session_port_proxy,
        "get_auth",
        lambda: SimpleNamespace(
            config=SimpleNamespace(
                cookie=SimpleNamespace(
                    name="blade_session",
                    refresh_name="blade_refresh",
                    same_site="lax",
                    secure=False,
                    refresh_max_age_seconds=7200,
                )
            ),
        ),
    )
    request = _make_request(
        path="/",
        query="redirect=http%3A%2F%2F21000-session-test.app.ba.test%2Fdash",
        headers={"cookie": "blade_refresh=refresh.user"},
        host="app.ba.test",
    )

    response = await session_port_proxy.app_auth_root(
        request,
        "http://21000-session-test.app.ba.test/dash",
    )

    assert response.status_code == 302
    assert response.headers["location"] == "http://21000-session-test.app.ba.test/dash"
    set_cookies = [
        value.decode("latin-1")
        for key, value in response.raw_headers
        if key.lower() == b"set-cookie"
    ]
    assert any("blade_session=jwt.user" in value for value in set_cookies)
    assert any("blade_refresh=refresh.user" in value for value in set_cookies)
    assert all("Domain=app.ba.test" in value for value in set_cookies)
    assert all("HttpOnly" in value for value in set_cookies)


@pytest.mark.asyncio
async def test_app_auth_root_uses_existing_parent_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.ba.test")

    async def _auth(_request, *, allow_query_token=False):
        return AuthenticatedUser(
            user_id="u1", username="u1", avatar_url=None, token="jwt.user"
        )

    monkeypatch.setattr(session_port_proxy, "authenticate_request", _auth)
    monkeypatch.setattr(
        session_port_proxy,
        "get_auth",
        lambda: SimpleNamespace(
            config=SimpleNamespace(
                cookie=SimpleNamespace(
                    name="blade_session",
                    refresh_name="blade_refresh",
                    same_site="lax",
                    secure=False,
                    refresh_max_age_seconds=7200,
                )
            )
        ),
    )
    request = _make_request(path="/", host="app.ba.test")

    response = await session_port_proxy.app_auth_root(
        request,
        "http://21000-session-test.app.ba.test/dash",
    )

    assert response.status_code == 302
    assert response.headers["location"] == "http://21000-session-test.app.ba.test/dash"
    set_cookie = response.headers["set-cookie"]
    assert "blade_session=jwt.user" in set_cookie
    assert "Domain=app.ba.test" in set_cookie
    assert "HttpOnly" in set_cookie


@pytest.mark.asyncio
async def test_app_auth_logout_clears_parent_domain_cookies(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.ba.test")
    monkeypatch.setattr(
        session_port_proxy,
        "get_auth",
        lambda: SimpleNamespace(
            config=SimpleNamespace(
                cookie=SimpleNamespace(
                    name="blade_session",
                    refresh_name="blade_refresh",
                    same_site="lax",
                    secure=False,
                )
            )
        ),
    )
    request = _make_request(path="/app-auth/logout", host="app.ba.test")

    response = await session_port_proxy.app_auth_logout(request)

    assert response.status_code == 204
    set_cookies = [
        value.decode("latin-1")
        for key, value in response.raw_headers
        if key.lower() == b"set-cookie"
    ]
    assert any(value.startswith("blade_session=") for value in set_cookies)
    assert any(value.startswith("blade_refresh=") for value in set_cookies)
    assert any(
        value.startswith("blade_session=") and "Domain=app.ba.test" in value
        for value in set_cookies
    )
    assert any(
        value.startswith("blade_session=") and "Domain=app.ba.test" not in value
        for value in set_cookies
    )
    assert any(
        value.startswith("blade_refresh=") and "Domain=app.ba.test" in value
        for value in set_cookies
    )
    assert any(
        value.startswith("blade_refresh=") and "Domain=app.ba.test" not in value
        for value in set_cookies
    )
    assert all("Max-Age=0" in value for value in set_cookies)


@pytest.mark.asyncio
async def test_app_auth_logout_redirects_after_clearing_parent_domain_cookies(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.ba.test")
    monkeypatch.setattr(
        session_port_proxy,
        "get_auth",
        lambda: SimpleNamespace(
            config=SimpleNamespace(
                cookie=SimpleNamespace(
                    name="blade_session",
                    refresh_name="blade_refresh",
                    same_site="lax",
                    secure=False,
                )
            )
        ),
    )
    request = _make_request(path="/app-auth/logout", host="app.ba.test")

    response = await session_port_proxy.app_auth_logout(
        request,
        "http://21000-session-test.app.ba.test/",
    )

    assert response.status_code == 302
    assert response.headers["location"] == "http://21000-session-test.app.ba.test/"
    assert "Max-Age=0" in response.headers["set-cookie"]


@pytest.mark.asyncio
async def test_app_auth_logout_rejects_open_redirect(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.ba.test")
    request = _make_request(path="/app-auth/logout", host="app.ba.test")

    with pytest.raises(HTTPException) as exc_info:
        await session_port_proxy.app_auth_logout(request, "http://evil.test/")

    assert exc_info.value.status_code == 400


@pytest.mark.asyncio
async def test_app_auth_root_rejects_open_redirect(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.ba.test")
    request = _make_request(path="/", host="app.ba.test")

    with pytest.raises(HTTPException) as exc_info:
        await session_port_proxy.app_auth_root(request, "http://evil.test/")

    assert exc_info.value.status_code == 400


@pytest.mark.asyncio
async def test_app_auth_root_requires_redirect(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.ba.test")
    request = _make_request(path="/", host="app.ba.test")

    with pytest.raises(HTTPException) as exc_info:
        await session_port_proxy.app_auth_root(request)

    assert exc_info.value.status_code == 400


@pytest.mark.asyncio
async def test_proxy_gate_api_unauth_raises_401(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_gate_auth(monkeypatch, ok=False)
    request = _make_request(headers={"accept": "application/json"})
    with pytest.raises(HTTPException) as exc_info:
        await session_port_proxy._proxy_gate(request, "http://x/")
    assert exc_info.value.status_code == 401
