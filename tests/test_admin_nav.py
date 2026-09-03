from __future__ import annotations

import json

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.auth import PLATFORM_USER_ID, AuthenticatedUser, UserDB
from blade_agent.server.nav_config import NAV_CONFIG_KEY, NavSettingsStore, NavTabSetting
from blade_agent.server.routes import admin_nav, config


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def _client(*, user_db: UserDB, store: NavSettingsStore, user_id: str) -> TestClient:
    app = FastAPI()
    app.include_router(admin_nav.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth(user_id)
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_nav_store] = lambda: store
    return TestClient(app)


def test_unconfigured_nav_returns_empty(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = NavSettingsStore(user_db)
    client = _client(user_db=user_db, store=store, user_id="admin")

    assert client.get("/api/admin/nav").json() == {"tabs": []}


def test_saved_tabs_round_trip(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = NavSettingsStore(user_db)
    client = _client(user_db=user_db, store=store, user_id="admin")

    tabs = [
        {"id": "factory", "visible": False, "name": "应用开发", "icon": "hammer", "open_mode": "panel"},
        {"id": "scheduled", "visible": True, "name": "", "icon": "", "open_mode": ""},
    ]
    response = client.put("/api/admin/nav", json={"tabs": tabs})

    assert response.status_code == 200
    assert response.json()["tabs"] == tabs
    assert client.get("/api/admin/nav").json()["tabs"] == tabs


def test_duplicate_tab_ids_keep_first(user_db: UserDB) -> None:
    store = NavSettingsStore(user_db)
    store.save(
        [
            NavTabSetting(id="factory", visible=False),
            NavTabSetting(id="factory", visible=True),
        ]
    )

    loaded = store.load()
    assert [tab.id for tab in loaded] == ["factory"]
    assert loaded[0].visible is False


def test_corrupt_saved_data_treated_as_unset(user_db: UserDB) -> None:
    user_db.set_preference(PLATFORM_USER_ID, NAV_CONFIG_KEY, "not json")
    assert NavSettingsStore(user_db).load() == []

    user_db.set_preference(
        PLATFORM_USER_ID, NAV_CONFIG_KEY, json.dumps({"tabs": [{"visible": True}]})
    )
    assert NavSettingsStore(user_db).load() == []


def test_non_admin_cannot_read_or_write(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = NavSettingsStore(user_db)
    client = _client(user_db=user_db, store=store, user_id="user")

    assert client.get("/api/admin/nav").status_code == 403
    response = client.put("/api/admin/nav", json={"tabs": [{"id": "factory"}]})
    assert response.status_code == 403
    assert store.load() == []


def test_blank_tab_id_rejected(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = NavSettingsStore(user_db)
    client = _client(user_db=user_db, store=store, user_id="admin")

    response = client.put("/api/admin/nav", json={"tabs": [{"id": ""}]})
    assert response.status_code == 422
    assert store.load() == []


def test_runtime_config_exposes_saved_tabs(user_db: UserDB, monkeypatch) -> None:
    store = NavSettingsStore(user_db)
    store.save([NavTabSetting(id="scheduled", visible=False)])
    monkeypatch.setattr(deps, "_nav_store", store)

    app = FastAPI()
    app.include_router(config.router)
    body = TestClient(app).get("/api/config").json()

    assert body["navTabs"] == [
        {"id": "scheduled", "visible": False, "name": "", "icon": "", "open_mode": ""}
    ]
