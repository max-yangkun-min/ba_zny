from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient
from types import SimpleNamespace

from blade_agent.server import deps
from blade_agent.server.auth import UserDB
from blade_agent.server.routes import user_preferences


def _client(user_db: UserDB, engine: object | None = None) -> TestClient:
    app = FastAPI()
    app.include_router(user_preferences.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "user-1"
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    if engine is not None:
        app.dependency_overrides[deps.get_engine] = lambda: engine
    return TestClient(app)


def test_user_preferences_crud(user_db: UserDB) -> None:
    with _client(user_db) as client:
        missing = client.get("/api/user/preferences/preferred_model")
        created = client.put(
            "/api/user/preferences/preferred_model",
            json={"value": "provider/model-a"},
        )
        loaded = client.get("/api/user/preferences/preferred_model")
        updated = client.put(
            "/api/user/preferences/preferred_model",
            json={"value": "provider/model-b"},
        )
        reloaded = client.get("/api/user/preferences/preferred_model")

    assert missing.status_code == 200
    assert missing.json() == {"value": None}
    assert created.status_code == 200
    assert created.json() == {"value": "provider/model-a"}
    assert loaded.json() == {"value": "provider/model-a"}
    assert updated.json() == {"value": "provider/model-b"}
    assert reloaded.json() == {"value": "provider/model-b"}


def test_restart_sandbox_route(user_db: UserDB) -> None:
    class _Engine:
        async def restart_user_sandbox(self, _user_id: str) -> SimpleNamespace:
            return SimpleNamespace(success=True, removed_containers=1, cleared_memo=2)

    with _client(user_db, _Engine()) as client:
        response = client.post("/api/users/me/restart-sandbox", json={})

    assert response.status_code == 200
    assert response.json() == {"removed_containers": 1, "cleared_memo": 2}
