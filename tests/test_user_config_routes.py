from __future__ import annotations

from types import SimpleNamespace

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import user_config


def _auth() -> AuthenticatedUser:
    return AuthenticatedUser(
        user_id="user-1",
        username="suannneg",
        avatar_url=None,
        token="user-token",
    )


def _client(monkeypatch, handler) -> TestClient:
    real_init = httpx.AsyncClient.__init__

    def init_with_mock_transport(self, *args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        real_init(self, *args, **kwargs)

    monkeypatch.setattr(httpx.AsyncClient, "__init__", init_with_mock_transport)
    monkeypatch.setattr(
        user_config,
        "get_auth",
        lambda: SimpleNamespace(
            config=SimpleNamespace(
                oauth=SimpleNamespace(internal_endpoint="http://blade-oauth:19000/")
            )
        ),
    )
    app = FastAPI()
    app.include_router(user_config.router)
    app.dependency_overrides[user_config.get_current_auth] = _auth
    return TestClient(app)


def test_get_user_config_value_forwards_token_and_selects_key(monkeypatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url == "http://blade-oauth:19000/api/v1/config/me"
        assert request.headers["authorization"] == "Bearer user-token"
        return httpx.Response(
            200,
            json={"logos": ["http://assets.test/ours.png", "http://assets.test/theirs.png"]},
        )

    with _client(monkeypatch, handler) as client:
        response = client.get("/api/users/me/config/logos")

    assert response.status_code == 200
    assert response.json() == {
        "key": "logos",
        "value": ["http://assets.test/ours.png", "http://assets.test/theirs.png"],
    }


def test_get_user_config_value_returns_not_found_for_missing_key(monkeypatch) -> None:
    with _client(monkeypatch, lambda request: httpx.Response(200, json={})) as client:
        response = client.get("/api/users/me/config/logos")

    assert response.status_code == 404


def test_get_user_config_value_handles_upstream_failure(monkeypatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("unreachable", request=request)

    with _client(monkeypatch, handler) as client:
        response = client.get("/api/users/me/config/logos")

    assert response.status_code == 502


def test_get_user_config_value_rejects_non_object_response(monkeypatch) -> None:
    with _client(monkeypatch, lambda request: httpx.Response(200, json=[])) as client:
        response = client.get("/api/users/me/config/logos")

    assert response.status_code == 502

