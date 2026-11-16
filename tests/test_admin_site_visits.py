from __future__ import annotations

import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server import deps
from blade_agent.server.app import create_app
from blade_agent.server.auth import PLATFORM_USER_ID, AuthenticatedUser, UserDB
from blade_agent.server.deps import get_user_db
from blade_agent.server.routes import admin_site_visits
from blade_agent.server.site_visits_config import (
    SITE_VISITS_CONFIG_KEY,
    SiteVisitsSettings,
    SiteVisitsSettingsStore,
)


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_client(tmp_path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    return TestClient(create_app(workspace=workspace))


def _admin_headers(user_id: str = "admin") -> dict[str, str]:
    get_user_db().grant_admin(user_id)
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=user_id,
    )
    return {"Authorization": f"Bearer {token}"}


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def _client(*, user_db: UserDB, store: SiteVisitsSettingsStore, user_id: str) -> TestClient:
    app = FastAPI()
    app.include_router(admin_site_visits.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth(user_id)
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_site_visits_store] = lambda: store
    return TestClient(app)


def test_unconfigured_site_visits_are_hidden(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    client = _client(user_db=user_db, store=SiteVisitsSettingsStore(user_db), user_id="admin")

    assert client.get("/api/admin/site-visits").json() == {"visible": False}


def test_visibility_round_trip(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = SiteVisitsSettingsStore(user_db)
    client = _client(user_db=user_db, store=store, user_id="admin")

    opened = client.put("/api/admin/site-visits", json={"visible": True})
    assert opened.status_code == 200
    assert opened.json() == {"visible": True}
    assert client.get("/api/admin/site-visits").json() == {"visible": True}

    closed = client.put("/api/admin/site-visits", json={"visible": False})
    assert closed.status_code == 200
    assert client.get("/api/admin/site-visits").json() == {"visible": False}


def test_non_admin_cannot_read_or_write(user_db: UserDB) -> None:
    user_db.grant_admin("boss")
    client = _client(user_db=user_db, store=SiteVisitsSettingsStore(user_db), user_id="member")

    assert client.get("/api/admin/site-visits").status_code == 403
    assert client.put("/api/admin/site-visits", json={"visible": True}).status_code == 403
    assert SiteVisitsSettingsStore(user_db).load() == SiteVisitsSettings()


def test_runtime_config_visibility_is_stored_for_go(tmp_path) -> None:
    """Python persists the preference consumed by Go's runtime config handler."""
    client = _make_client(tmp_path)
    assert client.get("/api/config").status_code == 404
    assert SiteVisitsSettingsStore(get_user_db()).load().visible is False
    headers = _admin_headers()
    assert (
        client.put("/api/admin/site-visits", headers=headers, json={"visible": True}).json()
        == {"visible": True}
    )
    assert json.loads(get_user_db().get_preference(PLATFORM_USER_ID, SITE_VISITS_CONFIG_KEY)) == {"schema_version": 1, "visible": True}

    assert (
        client.put("/api/admin/site-visits", headers=headers, json={"visible": False}).json()
        == {"visible": False}
    )
    assert json.loads(get_user_db().get_preference(PLATFORM_USER_ID, SITE_VISITS_CONFIG_KEY)) == {"schema_version": 1, "visible": False}


@pytest.mark.parametrize(
    "stored",
    [
        "not json",
        json.dumps(["visible"]),
        json.dumps({"visible": "true"}),
        json.dumps({"schema_version": 1}),
    ],
)
def test_unreadable_settings_fall_back_to_hidden(user_db: UserDB, stored: str) -> None:
    """坏数据按"未配置"处理：宁可默认隐藏，也不要让页面卡在坏配置上。"""
    user_db.set_preference(PLATFORM_USER_ID, SITE_VISITS_CONFIG_KEY, stored)

    assert SiteVisitsSettingsStore(user_db).load() == SiteVisitsSettings()
