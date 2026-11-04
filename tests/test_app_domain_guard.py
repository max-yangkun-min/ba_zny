from __future__ import annotations

import pytest
from fastapi import FastAPI, Request, WebSocket
from fastapi.testclient import TestClient

from blade_agent.server.app_domain_guard import AppDomainOriginGuard
from blade_agent.server.backend_marker import BackendMarker


pytestmark = pytest.mark.usefixtures("offline_app_runtime")

APP_ORIGIN = "https://3000-s1-test.apps.example.com"


def _make_client(monkeypatch: pytest.MonkeyPatch, domain: str | None) -> TestClient:
    if domain is None:
        monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    else:
        monkeypatch.setenv("BLADE_APP_DOMAIN", domain)
    app = FastAPI()

    @app.get("/api/me")
    def me(request: Request) -> dict[str, str | None]:
        return {
            "cookie": request.headers.get("cookie"),
            "authorization": request.headers.get("authorization"),
        }

    @app.websocket("/ws")
    async def ws(websocket: WebSocket) -> None:
        await websocket.accept()
        await websocket.send_text(websocket.headers.get("cookie") or "")
        await websocket.close()

    return TestClient(AppDomainOriginGuard(app))


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    return _make_client(monkeypatch, "https://apps.example.com")


def _get(client: TestClient, *, host: str, origin: str | None, **extra: str) -> dict:
    headers = {"host": host, "cookie": "blade_session=secret", **extra}
    if origin is not None:
        headers["origin"] = origin
    return client.get("/api/me", headers=headers).json()


def test_app_origin_to_platform_host_loses_cookie(client: TestClient) -> None:
    body = _get(client, host="agent.example.com", origin=APP_ORIGIN)
    assert body["cookie"] is None


def test_app_origin_keeps_bearer_token(client: TestClient) -> None:
    body = _get(
        client, host="agent.example.com", origin=APP_ORIGIN, authorization="Bearer t"
    )
    assert body == {"cookie": None, "authorization": "Bearer t"}


def test_published_domain_origin_also_loses_cookie(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_PUBLISHED_APP_DOMAIN", "https://example.site")
    c = _make_client(monkeypatch, "https://apps.example.com")
    body = _get(
        c, host="agent.example.com", origin="https://my-app-k3m9x2ab.example.site"
    )
    assert body["cookie"] is None


def test_app_origin_to_its_own_app_host_keeps_cookie(client: TestClient) -> None:
    body = _get(client, host="3000-s1-test.apps.example.com", origin=APP_ORIGIN)
    assert body["cookie"] == "blade_session=secret"


def test_platform_origin_keeps_cookie(client: TestClient) -> None:
    body = _get(client, host="agent.example.com", origin="https://hub.example.com")
    assert body["cookie"] == "blade_session=secret"


def test_no_origin_keeps_cookie(client: TestClient) -> None:
    body = _get(client, host="agent.example.com", origin=None)
    assert body["cookie"] == "blade_session=secret"


def test_app_domain_itself_is_not_an_app_host(client: TestClient) -> None:
    body = _get(client, host="agent.example.com", origin="https://apps.example.com")
    assert body["cookie"] == "blade_session=secret"


def test_websocket_from_app_origin_loses_cookie(client: TestClient) -> None:
    with client.websocket_connect(
        "/ws",
        headers={
            "host": "agent.example.com",
            "origin": APP_ORIGIN,
            "cookie": "blade_session=secret",
        },
    ) as ws:
        assert ws.receive_text() == ""


@pytest.mark.parametrize(
    "path",
    [
        "/api/auth/sdk/authorize",
        "/api/auth/sdk/token",
        "/api/auth/me",
        "/api/auth/refresh",
    ],
)
def test_app_host_rejects_non_login_auth_paths(client: TestClient, path: str) -> None:
    resp = client.get(
        path,
        headers={
            "host": "3000-s1-test.apps.example.com",
            "cookie": "blade_session=secret",
        },
    )
    assert resp.status_code == 403


@pytest.mark.parametrize(
    "path", ["/api/auth/login", "/api/auth/oauth/casdoor/callback", "/api/auth/logout"]
)
def test_app_host_allows_subdomain_login_paths(client: TestClient, path: str) -> None:
    resp = client.get(path, headers={"host": "3000-s1-test.apps.example.com"})
    assert resp.status_code != 403


def test_platform_host_keeps_all_auth_paths(client: TestClient) -> None:
    resp = client.get("/api/auth/sdk/authorize", headers={"host": "agent.example.com"})
    assert resp.status_code != 403


def test_platform_host_keeps_auth_paths_when_sharing_the_app_domain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """BLADE_APP_DOMAIN 是整个环境的根域时,agent 主站必须还能读登录方式。

    回归 2026-09-20:去掉域名里的 ``apps.`` 一节之后,agent / os / hub / oauth / gitea /
    llm 全被判成应用子域,``/api/auth/providers`` 一律 403,前端拿不到登录方式,整个
    环境登不上。
    """
    c = _make_client(monkeypatch, "https://dev003.example.com")
    for name in ("agent", "os", "hub", "oauth", "gitea", "llm"):
        resp = c.get(
            "/api/auth/providers", headers={"host": f"{name}.dev003.example.com"}
        )
        assert resp.status_code != 403, name
    for host in (
        "21070-s1-test.dev003.example.com",
        "app-chronometer-0tle0pkc.dev003.example.com",
    ):
        assert c.get("/api/auth/providers", headers={"host": host}).status_code == 403


def test_platform_host_keeps_cookie_when_sharing_the_app_domain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    c = _make_client(monkeypatch, "https://dev003.example.com")
    body = _get(
        c,
        host="agent.dev003.example.com",
        origin="https://hub.dev003.example.com",
    )
    assert body["cookie"] == "blade_session=secret"
    body = _get(
        c,
        host="agent.dev003.example.com",
        origin="https://21070-s1-test.dev003.example.com",
    )
    assert body["cookie"] is None


def test_guard_is_noop_without_app_domain(monkeypatch: pytest.MonkeyPatch) -> None:
    c = _make_client(monkeypatch, None)
    body = _get(c, host="agent.example.com", origin="https://x.apps.example.com")
    assert body["cookie"] == "blade_session=secret"


def test_guard_wraps_socketio_on_full_app(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # /socket.io/ 由 socketio.ASGIApp 直接分发,不经过 FastAPI 中间件——守卫必须套在它外面
    from blade_agent.server.app import create_app

    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    app = create_app(workspace=workspace)
    assert _wraps(app, AppDomainOriginGuard), _chain_of(app)
    assert isinstance(app, BackendMarker)


def _chain_of(app: object) -> str:
    """把 ASGI 包装链渲染成可读的字符串，方便断言失败时定位。"""
    names = []
    seen = set()
    current = app
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        names.append(type(current).__name__)
        current = getattr(current, "app", None)
    return " -> ".join(names)


def _wraps(app: object, wrapper: type) -> bool:
    """包装链里是否出现过 wrapper。"""
    seen = set()
    current = app
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, wrapper):
            return True
        current = getattr(current, "app", None)
    return False


def test_box_preview_origin_isolated_from_platform_cookie(monkeypatch):
    client = _make_client(monkeypatch, None)
    assert _get(client, host="localhost:8020", origin="http://localhost:21000")["cookie"] is None
    assert _get(client, host="localhost:21000", origin="http://localhost:21000")["cookie"] == "blade_session=secret"
    assert _get(client, host="localhost:8020", origin="http://localhost:21000", authorization="Bearer explicit")["authorization"] == "Bearer explicit"


@pytest.mark.parametrize(
    ("site", "mode", "stripped"),
    [
        ("cross-site", "cors", True),
        ("same-site", "cors", True),
        ("cross-site", "websocket", True),
        ("cross-site", "navigate", False),
        ("same-origin", "cors", False),
        ("none", "navigate", False),
    ],
    ids=["cross", "same-site", "ws", "nav", "same-origin", "none"],
)
def test_cross_site_subresource_loses_cookie(
    monkeypatch: pytest.MonkeyPatch, site: str, mode: str, stripped: bool
) -> None:
    client = _make_client(monkeypatch, None)
    body = _get(
        client,
        host="agent.example.com",
        origin="null",
        authorization="Bearer t",
        **{"sec-fetch-site": site, "sec-fetch-mode": mode},
    )
    assert body["authorization"] == "Bearer t"
    assert (body["cookie"] is None) is stripped


def test_cross_site_form_post_loses_cookie(monkeypatch: pytest.MonkeyPatch) -> None:
    app = FastAPI()

    @app.post("/api/sandbox/execute")
    def execute(request: Request) -> dict[str, str | None]:
        return {"cookie": request.headers.get("cookie")}

    client = TestClient(AppDomainOriginGuard(app))
    headers = {
        "host": "agent.example.com",
        "origin": "null",
        "cookie": "blade_session=secret",
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "content-type": "text/plain",
    }
    body = client.post("/api/sandbox/execute", headers=headers, content="{}").json()
    assert body["cookie"] is None


def test_null_origin_websocket_loses_cookie(monkeypatch: pytest.MonkeyPatch) -> None:
    client = _make_client(monkeypatch, None)
    headers = {"host": "agent.example.com", "cookie": "blade_session=secret"}
    null = {"origin": "null"}
    with client.websocket_connect("/ws", headers={**headers, **null}) as ws:
        assert ws.receive_text() == ""
    origin = {"origin": "http://agent.example.com"}
    with client.websocket_connect("/ws", headers={**headers, **origin}) as ws:
        assert ws.receive_text() == "blade_session=secret"
