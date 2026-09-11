from __future__ import annotations

import pytest
from fastapi import FastAPI, Request, WebSocket
from fastapi.testclient import TestClient

from blade_agent.server.app_domain_guard import AppDomainOriginGuard
from blade_agent.server.backend_marker import BackendMarker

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
    # SDK 接入的应用在应用子域上用 bearer 调平台,这是正当路径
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
    # 应用 JS 同源打 /api/auth/sdk/authorize 就能拿子域 cookie 静默换出 PAT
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
    app = create_app(workspace=workspace, skills_path=skills)
    # BackendMarker 只加一个响应头,守卫仍然在它里面直接包住 socket.io。
    assert isinstance(app, BackendMarker)
    assert isinstance(app.app, AppDomainOriginGuard)
