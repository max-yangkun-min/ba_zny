from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient
from types import SimpleNamespace

from blade_agent.server import deps
from blade_agent.server.auth import UserDB
from blade_agent.server.routes import go_schema, user_preferences


def _client(user_db: UserDB, engine: object | None = None) -> TestClient:
    app = FastAPI()
    app.include_router(user_preferences.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "user-1"
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    if engine is not None:
        app.dependency_overrides[deps.get_engine] = lambda: engine
    return TestClient(app)


def test_bss_mode_moves_computer_maintenance_to_os(user_db: UserDB) -> None:
    engine = SimpleNamespace(_config=SimpleNamespace())
    with _client(user_db, engine) as client:
        for method, path in (
            ("POST", "/api/users/me/reset-computer"),
            ("POST", "/api/users/me/restart-sandbox"),
            ("GET", "/api/users/me/computer-upgrade"),
            ("POST", "/api/users/me/upgrade-computer"),
        ):
            response = client.request(method, path, json={})
            assert response.status_code == 410, (path, response.text)


def test_migrated_user_settings_routes_fail_closed() -> None:
    """生产 nginx 把这 8 条送 Go。直连 Python 的请求不能复活已删除的实现，
    所以声明只是 stub——它在碰到任何存储之前就抛 404。"""
    app = FastAPI()
    app.include_router(go_schema.user_settings_router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "user-1"

    with TestClient(app) as client:
        for method, path in (
            ("GET", "/api/user/preferences?key=preferred_model"),
            ("GET", "/api/user/preferences/preferred_model"),
            ("PUT", "/api/user/preferences/preferred_model"),
            ("GET", "/api/users/me/preferences/sandbox.persistent_default"),
            ("PUT", "/api/users/me/preferences/sandbox.persistent_default"),
            ("GET", "/api/user/env-buckets"),
            ("GET", "/api/user/env-buckets/global"),
            ("PUT", "/api/user/env-buckets/global"),
            ("DELETE", "/api/user/env-buckets/global"),
            ("GET", "/api/users/me/config/logos"),
        ):
            response = client.request(method, path, json={"value": "true", "env": {}})
            assert response.status_code == 404, (method, path, response.text)
