from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.routes import user_preferences


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(user_preferences.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "user-1"
    return TestClient(app)


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", "/api/users/me/reset-computer"),
        ("POST", "/api/users/me/restart-sandbox"),
        ("GET", "/api/users/me/computer-upgrade"),
        ("POST", "/api/users/me/upgrade-computer"),
    ],
)
def test_ba_lifecycle_routes_direct_to_os(method: str, path: str) -> None:
    response = _client().request(method, path)

    assert response.status_code == 410
    assert "Blade OS" in response.json()["detail"]
