from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.auth import UserDB
from blade_agent.server.routes import user_preferences


def _client(user_db: UserDB) -> TestClient:
    app = FastAPI()
    app.include_router(user_preferences.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "user-1"
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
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
