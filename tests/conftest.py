"""Pytest 公共 fixture 与 sys.path 预置。"""

from __future__ import annotations

import sqlite3
import sys
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.middleware.sessions import SessionMiddleware

sys.path.insert(0, str(Path(__file__).parent))

from blade_agent.server.auth import UserDB  # noqa: E402
from blade_agent.server import deps as deps_module  # noqa: E402
from blade_agent.server.oauth.consumer import routes as oauth_consumer_routes  # noqa: E402
from blade_agent.server.routes import auth as auth_routes  # noqa: E402


@pytest.fixture
def user_db() -> UserDB:
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    db = UserDB(Path("/tmp/test-oauth.db"), conn=conn)
    try:
        yield db
    finally:
        conn.close()


@pytest.fixture
def app(user_db: UserDB, monkeypatch: pytest.MonkeyPatch) -> FastAPI:
    monkeypatch.setattr(auth_routes, "get_user_db", lambda: user_db)
    monkeypatch.setattr(oauth_consumer_routes, "get_user_db", lambda: user_db)
    monkeypatch.setattr(deps_module, "get_user_db", lambda: user_db)

    app = FastAPI()
    app.add_middleware(SessionMiddleware, secret_key="test-secret")
    app.include_router(auth_routes.router)
    app.include_router(oauth_consumer_routes.router)
    return app


@pytest.fixture
def client(app: FastAPI) -> TestClient:
    with TestClient(app) as test_client:
        yield test_client
