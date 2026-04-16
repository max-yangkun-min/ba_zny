from __future__ import annotations

import os
import sqlite3
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httpx
import jwt
from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
from starlette.middleware.sessions import SessionMiddleware

import blade_agent.server.deps as deps_module
from blade_agent.server.auth import JWT_ALGORITHM, JWT_SECRET, UserDB
from blade_agent.server.oauth import oauth
from blade_agent.server.oauth.consumer import providers as oauth_provider_module
from blade_agent.server.oauth.consumer import routes as oauth_consumer_routes
from blade_agent.server.routes import auth as auth_routes

pytestmark = pytest.mark.e2e

_DEFAULT_CASDOOR_ISSUER_URL = "http://localhost:9000"
_DEFAULT_CALLBACK_BASE_URL = "http://localhost:8020"
_DEFAULT_CLIENT_ID = "313e69d7a7f2d1bf5506"
_DEFAULT_CLIENT_SECRET = "4aea83f45fec62a27269f01ccaf338b9"
_DEFAULT_RESOURCE_AUDIENCE = "https://blade-hq.internal/api"
_DEFAULT_FRONTEND_REDIRECT_URI = "http://localhost:5927/auth/callback/casdoor?next=%2Fworkbench"
_DEFAULT_APPLICATION = "blade-agent"
_DEFAULT_ORGANIZATION = "blade-hq"
_DEFAULT_USERNAME = "user"
_DEFAULT_PASSWORD = "blade123"


def _env_or_default(name: str, default: str) -> str:
    return os.environ.get(name, "").strip() or default


def _service_is_reachable(url: str) -> bool:
    try:
        response = httpx.get(url, follow_redirects=True, timeout=5.0)
    except httpx.HTTPError:
        return False
    return response.status_code < 500


@pytest.fixture
def casdoor_settings(monkeypatch: pytest.MonkeyPatch) -> dict[str, str]:
    settings = {
        "CASDOOR_ISSUER_URL": _env_or_default(
            "CASDOOR_ISSUER_URL", _DEFAULT_CASDOOR_ISSUER_URL
        ),
        "CASDOOR_CLIENT_ID": _env_or_default("CASDOOR_CLIENT_ID", _DEFAULT_CLIENT_ID),
        "CASDOOR_CLIENT_SECRET": _env_or_default(
            "CASDOOR_CLIENT_SECRET", _DEFAULT_CLIENT_SECRET
        ),
        "CASDOOR_RESOURCE_AUDIENCE": _env_or_default(
            "CASDOOR_RESOURCE_AUDIENCE", _DEFAULT_RESOURCE_AUDIENCE
        ),
        "OAUTH_CALLBACK_BASE_URL": _env_or_default(
            "OAUTH_CALLBACK_BASE_URL", _DEFAULT_CALLBACK_BASE_URL
        ),
    }
    for key, value in settings.items():
        monkeypatch.setenv(key, value)
    return settings


@pytest.fixture
def client(
    casdoor_settings: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> TestClient:
    del casdoor_settings

    conn = sqlite3.connect(":memory:", check_same_thread=False)
    user_db = UserDB(Path("/tmp/test-casdoor-e2e.db"), conn=conn)

    registry_backup = dict(getattr(oauth, "_registry", {}))
    clients_backup = dict(getattr(oauth, "_clients", {}))
    providers_backup = list(oauth_provider_module._registered_providers)

    monkeypatch.setattr(auth_routes, "get_user_db", lambda: user_db)
    monkeypatch.setattr(oauth_consumer_routes, "get_user_db", lambda: user_db)
    monkeypatch.setattr(deps_module, "get_user_db", lambda: user_db)

    getattr(oauth, "_registry").clear()
    getattr(oauth, "_clients").clear()
    oauth_provider_module._registered_providers.clear()
    oauth_provider_module.register_providers()

    app = FastAPI()
    app.add_middleware(SessionMiddleware, secret_key="test-secret")
    app.include_router(auth_routes.router)
    app.include_router(oauth_consumer_routes.router)

    try:
        with TestClient(app) as test_client:
            yield test_client
    finally:
        getattr(oauth, "_registry").clear()
        getattr(oauth, "_registry").update(registry_backup)
        getattr(oauth, "_clients").clear()
        getattr(oauth, "_clients").update(clients_backup)
        oauth_provider_module._registered_providers.clear()
        oauth_provider_module._registered_providers.extend(providers_backup)
        conn.close()


def test_casdoor_oidc_login_e2e(
    client: TestClient,
    casdoor_settings: dict[str, str],
) -> None:
    issuer_url = casdoor_settings["CASDOOR_ISSUER_URL"]
    if not _service_is_reachable(f"{issuer_url}/.well-known/openid-configuration"):
        pytest.skip(f"Casdoor is not reachable: {issuer_url}")

    authorize_response = client.get(
        "/api/auth/oauth/casdoor/authorize",
        params={"redirect_uri": _DEFAULT_FRONTEND_REDIRECT_URI},
        follow_redirects=False,
    )

    assert authorize_response.status_code == 302
    authorize_query = parse_qs(urlsplit(authorize_response.headers["location"]).query)

    login_params = {
        "clientId": authorize_query["client_id"][0],
        "responseType": authorize_query["response_type"][0],
        "redirectUri": authorize_query["redirect_uri"][0],
        "type": "code",
        "scope": authorize_query["scope"][0],
        "state": authorize_query["state"][0],
        "nonce": authorize_query["nonce"][0],
        "resource": authorize_query["resource"][0],
    }
    login_body = {
        "type": "code",
        "signinMethod": "Password",
        "organization": _DEFAULT_ORGANIZATION,
        "application": _DEFAULT_APPLICATION,
        "username": _DEFAULT_USERNAME,
        "password": _DEFAULT_PASSWORD,
    }

    with httpx.Client(follow_redirects=True, timeout=10.0) as http_client:
        casdoor_login_response = http_client.post(
            f"{issuer_url}/api/login",
            params=login_params,
            json=login_body,
        )

    assert casdoor_login_response.status_code == 200
    casdoor_payload = casdoor_login_response.json()
    assert casdoor_payload["status"] == "ok"
    authorization_code = str(casdoor_payload["data"]).strip()
    assert authorization_code

    callback_response = client.get(
        "/api/auth/oauth/casdoor/callback",
        params={
            "code": authorization_code,
            "state": authorize_query["state"][0],
        },
        follow_redirects=False,
    )

    assert callback_response.status_code == 302
    callback_location = callback_response.headers["location"]
    callback_query = parse_qs(urlsplit(callback_location).query)
    access_token = callback_query["token"][0]

    assert access_token
    assert "error" not in callback_query

    payload = jwt.decode(
        access_token,
        JWT_SECRET,
        algorithms=[JWT_ALGORITHM],
        options={"verify_exp": False},
    )
    assert isinstance(payload["sub"], str) and payload["sub"].strip()

    me_response = client.get(
        "/api/auth/me",
        headers={"Authorization": f"Bearer {access_token}"},
    )

    assert me_response.status_code == 200
    me_payload = me_response.json()
    assert isinstance(me_payload["id"], str) and me_payload["id"].strip()
    assert isinstance(me_payload["username"], str) and me_payload["username"].strip()
