from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

from fastapi import FastAPI
from fastapi.responses import RedirectResponse
from fastapi.testclient import TestClient
import pytest
from starlette.middleware.sessions import SessionMiddleware

import blade_agent.server.auth as auth_module
from blade_agent.server.auth import UserDB, create_token
from blade_agent.server.oauth.consumer import routes as oauth_consumer_routes
from blade_agent.server.oauth.models import OAuthUserInfo
from blade_agent.server.oauth.provider import routes as oauth_provider_routes
from blade_agent.server.routes import auth as auth_routes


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
    monkeypatch.setattr(oauth_provider_routes, "get_user_db", lambda: user_db)

    app = FastAPI()
    app.add_middleware(SessionMiddleware, secret_key="test-secret")
    app.include_router(auth_routes.router)
    app.include_router(oauth_provider_routes.router)
    return app


@pytest.fixture
def client(app: FastAPI) -> TestClient:
    with TestClient(app) as test_client:
        yield test_client


class _DummyOAuthClient:
    async def authorize_redirect(self, request, redirect_uri: str, state: str):
        return RedirectResponse(f"https://provider.example.test/oauth?redirect_uri={quote(redirect_uri)}&state={state}")

    async def authorize_access_token(self, request):
        del request
        return {
            "userinfo": {
                "open_id": "open-feishu",
                "union_id": "union-feishu",
                "name": "feishu-user",
                "picture": "https://example.com/feishu.png",
            }
        }


def _oauth_info(
    *,
    provider_user_id: str = "open-1",
    union_id: str | None = "union-1",
    username: str = "alice",
    avatar_url: str | None = "https://example.com/alice.png",
) -> OAuthUserInfo:
    return OAuthUserInfo(
        provider_user_id=provider_user_id,
        union_id=union_id,
        username=username,
        avatar_url=avatar_url,
    )


def _oauth_client_config(redirect_uri: str = "https://skill-registry.example.com/callback") -> str:
    return json.dumps(
        [
            {
                "client_id": "skill-registry",
                "client_secret": "skill-secret",
                "redirect_uris": [redirect_uri],
                "name": "Skill Registry",
            }
        ]
    )


def _authorize_code(
    client: TestClient,
    *,
    user_token: str,
    redirect_uri: str = "https://skill-registry.example.com/callback",
    state: str = "state-123",
    scope: str = "read",
) -> str:
    response = client.get(
        "/api/oauth/authorize",
        params={
            "client_id": "skill-registry",
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "state": state,
            "scope": scope,
        },
        headers={"Authorization": f"Bearer {user_token}"},
        follow_redirects=False,
    )
    assert response.status_code == 302

    location = response.headers["location"]
    parsed = urlsplit(location)
    query = parse_qs(parsed.query)
    assert parsed.scheme == "https"
    assert parsed.netloc == "skill-registry.example.com"
    assert parsed.path == "/callback"
    assert query["state"] == [state]
    return query["code"][0]


def _exchange_token(
    client: TestClient,
    *,
    code: str,
    redirect_uri: str = "https://skill-registry.example.com/callback",
) -> dict:
    response = client.post(
        "/api/oauth/token",
        data={
            "grant_type": "authorization_code",
            "code": code,
            "client_id": "skill-registry",
            "client_secret": "skill-secret",
            "redirect_uri": redirect_uri,
        },
    )
    assert response.status_code == 200
    return response.json()


def test_create_oauth_user(user_db: UserDB) -> None:
    user = user_db.create_oauth_user("alice", "https://example.com/alice.png")

    row = user_db._conn.execute(
        "SELECT username, password_hash, avatar_url FROM users WHERE id = ?",
        (user.id,),
    ).fetchone()

    assert row == ("alice", "", "https://example.com/alice.png")
    assert user.avatar_url == "https://example.com/alice.png"


def test_verify_rejects_oauth_user(user_db: UserDB) -> None:
    user_db.create_oauth_user("alice", "https://example.com/alice.png")

    assert user_db.verify("alice", "secret") is None


def test_find_or_create_new_user(user_db: UserDB) -> None:
    info = _oauth_info()

    user = user_db.find_or_create_oauth_user("feishu", info)

    oauth_row = user_db._conn.execute(
        """
        SELECT provider, provider_user_id, union_id, provider_username, avatar_url
        FROM oauth_accounts
        WHERE user_id = ?
        """,
        (user.id,),
    ).fetchone()
    user_row = user_db._conn.execute(
        "SELECT username, password_hash, avatar_url FROM users WHERE id = ?",
        (user.id,),
    ).fetchone()

    assert user.username == "alice"
    assert oauth_row == (
        "feishu",
        "open-1",
        "union-1",
        "alice",
        "https://example.com/alice.png",
    )
    assert user_row == ("alice", "", "https://example.com/alice.png")


def test_find_or_create_existing_user(user_db: UserDB) -> None:
    first = user_db.find_or_create_oauth_user("feishu", _oauth_info())

    updated = user_db.find_or_create_oauth_user(
        "feishu",
        _oauth_info(
            provider_user_id="open-1",
            union_id="union-1",
            username="alice-renamed",
            avatar_url="https://example.com/alice-new.png",
        ),
    )

    oauth_row = user_db._conn.execute(
        """
        SELECT user_id, provider_username, avatar_url
        FROM oauth_accounts
        WHERE provider = ? AND provider_user_id = ?
        """,
        ("feishu", "open-1"),
    ).fetchone()

    assert updated.id == first.id
    assert updated.avatar_url == "https://example.com/alice-new.png"
    assert oauth_row == (
        first.id,
        "alice-renamed",
        "https://example.com/alice-new.png",
    )


def test_find_or_create_link_by_union_id(user_db: UserDB) -> None:
    first = user_db.find_or_create_oauth_user(
        "feishu",
        _oauth_info(provider_user_id="open-1", union_id="union-shared", username="alice"),
    )

    second = user_db.find_or_create_oauth_user(
        "blade-agent",
        _oauth_info(
            provider_user_id="blade-1",
            union_id="union-shared",
            username="alice-from-provider",
            avatar_url="https://example.com/blade.png",
        ),
    )

    rows = user_db._conn.execute(
        """
        SELECT provider, provider_user_id, union_id
        FROM oauth_accounts
        WHERE user_id = ?
        ORDER BY provider
        """,
        (first.id,),
    ).fetchall()

    assert second.id == first.id
    assert rows == [
        ("blade-agent", "blade-1", "union-shared"),
        ("feishu", "open-1", "union-shared"),
    ]


def test_ensure_unique_username(user_db: UserDB, monkeypatch: pytest.MonkeyPatch) -> None:
    user_db.create("alice", "secret")
    monkeypatch.setattr(auth_module.secrets, "token_hex", lambda _: "abcd")

    username = user_db.ensure_unique_username("alice")

    assert username == "alice_abcd"


def test_avatar_url_in_responses(user_db: UserDB, client: TestClient) -> None:
    user = user_db.find_or_create_oauth_user(
        "feishu",
        _oauth_info(
            provider_user_id="open-avatar",
            union_id="union-avatar",
            username="avatar-user",
            avatar_url="https://example.com/avatar.png",
        ),
    )

    response = client.get(
        "/api/auth/me",
        headers={"Authorization": f"Bearer {create_token(user)}"},
    )

    assert response.status_code == 200
    assert response.json() == {
        "id": user.id,
        "username": "avatar-user",
        "avatar_url": "https://example.com/avatar.png",
    }


def test_disable_password_auth(
    user_db: UserDB, client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DISABLE_PASSWORD_AUTH", "true")

    register_response = client.post(
        "/api/auth/register",
        json={"username": "alice", "password": "secret"},
    )
    login_response = client.post(
        "/api/auth/login",
        json={"username": "alice", "password": "secret"},
    )

    assert register_response.status_code == 403
    assert register_response.json() == {"detail": "Password registration is disabled"}
    assert login_response.status_code == 403
    assert login_response.json() == {"detail": "Password login is disabled"}


def test_authorize_without_login(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OAUTH_CLIENTS", _oauth_client_config())

    response = client.get(
        "/api/oauth/authorize",
        params={
            "client_id": "skill-registry",
            "redirect_uri": "https://skill-registry.example.com/callback",
            "response_type": "code",
            "state": "state-123",
        },
        follow_redirects=False,
    )

    assert response.status_code == 302
    location = response.headers["location"]
    next_param = parse_qs(urlsplit(location).query)["next"]
    assert next_param == [
        "/api/oauth/authorize?client_id=skill-registry&redirect_uri=https%3A%2F%2Fskill-registry.example.com%2Fcallback&response_type=code&state=state-123"
    ]


def test_consumer_providers_returns_authorize_base_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        oauth_consumer_routes,
        "get_registered_providers",
        lambda: ["feishu"],
    )
    monkeypatch.setenv("OAUTH_CALLBACK_BASE_URL", "http://localhost:8927")

    app = FastAPI()
    app.add_middleware(SessionMiddleware, secret_key="test-secret")
    app.include_router(oauth_consumer_routes.router)

    with TestClient(app) as test_client:
        response = test_client.get("/api/auth/oauth/providers")

    assert response.status_code == 200
    assert response.json() == {
        "providers": ["feishu"],
        "password_enabled": True,
        "authorize_base_url": "http://localhost:8927",
    }


def test_authorize_invalid_client(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OAUTH_CLIENTS", _oauth_client_config())

    response = client.get(
        "/api/oauth/authorize",
        params={
            "client_id": "unknown-client",
            "redirect_uri": "https://skill-registry.example.com/callback",
            "response_type": "code",
        },
        follow_redirects=False,
    )

    assert response.status_code == 400
    assert response.json() == {"detail": "Invalid client_id"}


def test_token_exchange(
    user_db: UserDB, client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OAUTH_CLIENTS", _oauth_client_config())
    user = user_db.create("alice", "secret")

    code = _authorize_code(client, user_token=create_token(user))
    payload = _exchange_token(client, code=code)

    assert payload["token_type"] == "Bearer"
    assert payload["expires_in"] == 3600
    assert isinstance(payload["access_token"], str)
    assert payload["access_token"]


def test_authorize_with_browser_session(
    user_db: UserDB, client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OAUTH_CLIENTS", _oauth_client_config())
    user_db.create("alice", "secret")

    login_response = client.post(
        "/api/auth/login",
        json={"username": "alice", "password": "secret"},
    )
    assert login_response.status_code == 200

    response = client.get(
        "/api/oauth/authorize",
        params={
            "client_id": "skill-registry",
            "redirect_uri": "https://skill-registry.example.com/callback",
            "response_type": "code",
            "state": "browser-state",
        },
        follow_redirects=False,
    )

    assert response.status_code == 302
    parsed = urlsplit(response.headers["location"])
    query = parse_qs(parsed.query)
    assert parsed.scheme == "https"
    assert parsed.netloc == "skill-registry.example.com"
    assert query["state"] == ["browser-state"]
    assert query["code"]


def test_logout_clears_browser_session(
    user_db: UserDB, client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OAUTH_CLIENTS", _oauth_client_config())
    user_db.create("alice", "secret")

    login_response = client.post(
        "/api/auth/login",
        json={"username": "alice", "password": "secret"},
    )
    assert login_response.status_code == 200

    logout_response = client.post("/api/auth/logout")
    assert logout_response.status_code == 200
    assert logout_response.json() == {"ok": True}

    response = client.get(
        "/api/oauth/authorize",
        params={
            "client_id": "skill-registry",
            "redirect_uri": "https://skill-registry.example.com/callback",
            "response_type": "code",
            "state": "after-logout",
        },
        follow_redirects=False,
    )

    assert response.status_code == 302
    next_param = parse_qs(urlsplit(response.headers["location"]).query)["next"]
    assert next_param == [
        "/api/oauth/authorize?client_id=skill-registry&redirect_uri=https%3A%2F%2Fskill-registry.example.com%2Fcallback&response_type=code&state=after-logout"
    ]


def test_token_code_reuse(
    user_db: UserDB, client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OAUTH_CLIENTS", _oauth_client_config())
    user = user_db.create("alice", "secret")

    code = _authorize_code(client, user_token=create_token(user))

    first = client.post(
        "/api/oauth/token",
        data={
            "grant_type": "authorization_code",
            "code": code,
            "client_id": "skill-registry",
            "client_secret": "skill-secret",
            "redirect_uri": "https://skill-registry.example.com/callback",
        },
    )
    second = client.post(
        "/api/oauth/token",
        data={
            "grant_type": "authorization_code",
            "code": code,
            "client_id": "skill-registry",
            "client_secret": "skill-secret",
            "redirect_uri": "https://skill-registry.example.com/callback",
        },
    )

    assert first.status_code == 200
    assert second.status_code == 400
    assert second.json() == {"detail": "Authorization code already used"}


def test_userinfo(user_db: UserDB, client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OAUTH_CLIENTS", _oauth_client_config())
    user = user_db.find_or_create_oauth_user(
        "feishu",
        _oauth_info(
            provider_user_id="open-userinfo",
            union_id="union-userinfo",
            username="alice",
            avatar_url="https://example.com/alice.png",
        ),
    )

    code = _authorize_code(client, user_token=create_token(user))
    token_payload = _exchange_token(client, code=code)

    response = client.get(
        "/api/oauth/userinfo",
        headers={"Authorization": f"Bearer {token_payload['access_token']}"},
    )

    assert response.status_code == 200
    assert response.json() == {
        "id": user.id,
        "username": "alice",
        "avatar_url": "https://example.com/alice.png",
        "union_id": "union-userinfo",
    }


def test_consumer_authorize_rejects_untrusted_redirect_uri(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        oauth_consumer_routes,
        "get_registered_providers",
        lambda: ["feishu"],
    )
    monkeypatch.setattr(
        oauth_consumer_routes.oauth,
        "create_client",
        lambda provider: _DummyOAuthClient() if provider == "feishu" else None,
    )

    app = FastAPI()
    app.add_middleware(SessionMiddleware, secret_key="test-secret")
    app.include_router(oauth_consumer_routes.router)

    with TestClient(app) as test_client:
        response = test_client.get(
            "/api/auth/oauth/feishu/authorize",
            params={"redirect_uri": "https://evil.example.com/callback"},
            follow_redirects=False,
        )

    assert response.status_code == 400
    assert response.json() == {"detail": "Untrusted redirect_uri"}


def test_consumer_authorize_accepts_referer_origin(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        oauth_consumer_routes,
        "get_registered_providers",
        lambda: ["feishu"],
    )
    monkeypatch.setattr(
        oauth_consumer_routes.oauth,
        "create_client",
        lambda provider: _DummyOAuthClient() if provider == "feishu" else None,
    )

    app = FastAPI()
    app.add_middleware(SessionMiddleware, secret_key="test-secret")
    app.include_router(oauth_consumer_routes.router)

    with TestClient(app) as test_client:
        response = test_client.get(
            "/api/auth/oauth/feishu/authorize",
            params={"redirect_uri": "http://localhost:5927/auth/callback/feishu"},
            headers={"Referer": "http://localhost:5927/login"},
            follow_redirects=False,
        )

    assert response.status_code == 307
    location = response.headers["location"]
    assert location.startswith("https://provider.example.test/oauth?")
    assert "state=" in location


def test_oauth_consumer_login_persists_session_for_provider_authorize(
    user_db: UserDB, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OAUTH_CLIENTS", _oauth_client_config())
    monkeypatch.setattr(
        oauth_consumer_routes,
        "get_registered_providers",
        lambda: ["feishu"],
    )
    monkeypatch.setattr(
        oauth_consumer_routes.oauth,
        "create_client",
        lambda provider: _DummyOAuthClient() if provider == "feishu" else None,
    )
    monkeypatch.setattr(oauth_consumer_routes, "get_user_db", lambda: user_db)
    monkeypatch.setattr(oauth_provider_routes, "get_user_db", lambda: user_db)

    app = FastAPI()
    app.add_middleware(SessionMiddleware, secret_key="test-secret")
    app.include_router(oauth_consumer_routes.router)
    app.include_router(oauth_provider_routes.router)

    with TestClient(app) as test_client:
        authorize_response = test_client.get(
            "/api/auth/oauth/feishu/authorize",
            params={"redirect_uri": "http://localhost:5927/auth/callback/feishu"},
            follow_redirects=False,
        )
        assert authorize_response.status_code == 307
        state = parse_qs(urlsplit(authorize_response.headers["location"]).query)["state"][0]

        callback_response = test_client.get(
            "/api/auth/oauth/feishu/callback",
            params={"state": state},
            follow_redirects=False,
        )
        assert callback_response.status_code == 307
        callback_location = callback_response.headers["location"]
        assert callback_location.startswith(
            "http://localhost:5927/auth/callback/feishu?token="
        )

        provider_response = test_client.get(
            "/api/oauth/authorize",
            params={
                "client_id": "skill-registry",
                "redirect_uri": "https://skill-registry.example.com/callback",
                "response_type": "code",
                "state": "oauth-login-state",
            },
            follow_redirects=False,
        )

    assert provider_response.status_code == 302
    parsed = urlsplit(provider_response.headers["location"])
    query = parse_qs(parsed.query)
    assert parsed.scheme == "https"
    assert parsed.netloc == "skill-registry.example.com"
    assert query["state"] == ["oauth-login-state"]
    assert query["code"]
