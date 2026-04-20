from __future__ import annotations

from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.routes import registry, skill_data


def _build_client() -> TestClient:
    app = FastAPI()
    app.include_router(registry.router)
    app.include_router(skill_data.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "user-1"
    app.dependency_overrides[deps.get_current_auth] = lambda: SimpleNamespace(
        user_id="user-1",
        username="tester",
        avatar_url=None,
        auth_type="local",
        token="",
        claims={},
    )
    return TestClient(app)


def test_registry_and_skill_data_routes_return_503_when_registry_disabled(monkeypatch) -> None:
    monkeypatch.setenv("SKILL_REGISTRY_URL", "")

    with _build_client() as client:
        registry_response = client.get("/api/registry/resources")
        add_resource_response = client.post(
            "/api/sessions/session-1/skill-add-resource",
            json={
                "id": "resource-1",
                "name": "demo resource",
                "type": "tools",
                "subtype": "http",
                "config": {},
            },
        )
        publish_response = client.post(
            "/api/sessions/session-1/skill-publish",
            json={"org": "default", "version": "1.0.0"},
        )

    assert registry_response.status_code == 503
    assert registry_response.json() == {"detail": "skill registry disabled"}
    assert add_resource_response.status_code == 503
    assert add_resource_response.json() == {"detail": "skill registry disabled"}
    assert publish_response.status_code == 503
    assert publish_response.json() == {"detail": "skill registry disabled"}
