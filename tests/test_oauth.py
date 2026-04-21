from __future__ import annotations

import sqlite3
import threading
from pathlib import Path
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, quote, urlsplit

from fastapi import FastAPI
from fastapi.responses import RedirectResponse
from fastapi.testclient import TestClient
import jwt
import pytest
from starlette.requests import Request
from starlette.middleware.sessions import SessionMiddleware

import blade_agent.server.auth as auth_module
import blade_agent.server.app as app_module
import blade_agent.server.deps as deps_module
import blade_agent.host.vibe_coding.store as vibe_store_module
from blade_agent.host.sessions.index import SessionIndex
from blade_agent.host.vibe_coding import VibeCodingConfigStore
from blade_agent.server.auth import UserDB, create_token
from blade_agent.server.auth_cookies import TOKEN_COOKIE_NAME
from blade_agent.server.oauth.consumer import routes as oauth_consumer_routes
from blade_agent.server.oauth.consumer import providers as oauth_consumer_providers
from blade_agent.server.routes.skill_data import _build_registry_auth_headers


class _DummyOAuthClient:
    def __init__(
        self,
        *,
        userinfo: dict[str, str] | None = None,
        access_token: str = "casdoor-access-token",
        callback_error: Exception | None = None,
    ) -> None:
        self.userinfo = userinfo or {
            "sub": "casdoor-sub-1",
            "preferred_username": "casdoor-user",
            "picture": "https://example.com/casdoor.png",
        }
        self.access_token = access_token
        self.callback_error = callback_error
        self.authorize_calls: list[dict[str, str]] = []
        self.callback_calls: list[dict[str, str]] = []

    async def authorize_redirect(
        self,
        request,
        redirect_uri: str,
        state: str,
    ):
        del request
        self.authorize_calls.append(
            {
                "redirect_uri": redirect_uri,
                "state": state,
            }
        )
        return RedirectResponse(
            "https://provider.example.test/oauth"
            f"?redirect_uri={quote(redirect_uri)}&state={state}",
            status_code=307,
        )

    async def authorize_access_token(self, request, **kwargs):
        del request
        self.callback_calls.append({key: str(value) for key, value in kwargs.items()})
        if self.callback_error is not None:
            raise self.callback_error
        return {
            "access_token": self.access_token,
            "userinfo": self.userinfo,
        }


class _DummyCasdoorVerifier:
    def __init__(self, claims_by_token: dict[str, dict[str, str]]) -> None:
        self.claims_by_token = claims_by_token

    def verify(self, token: str) -> dict[str, str] | None:
        return self.claims_by_token.get(token)




def _authorize_callback_flow(client: TestClient) -> str:
    authorize_response = client.get(
        "/api/auth/oauth/casdoor/authorize",
        params={"redirect_uri": "http://localhost:5927/auth/callback/casdoor?next=%2Fworkbench"},
        follow_redirects=False,
    )
    assert authorize_response.status_code == 307
    return parse_qs(urlsplit(authorize_response.headers["location"]).query)["state"][0]


def test_create_oauth_user(user_db: UserDB) -> None:
    user = user_db.create_oauth_user("alice", "https://example.com/alice.png")

    with user_db._connection() as conn:
        row = conn.execute(
            "SELECT username, password_hash, avatar_url FROM users WHERE id = ?",
            (user.id,),
        ).fetchone()

    assert row == ("alice", "", "https://example.com/alice.png")
    assert user.avatar_url == "https://example.com/alice.png"


def test_create_token_expires_in_one_week(user_db: UserDB) -> None:
    user = user_db.create("alice", "secret")

    before = datetime.now(timezone.utc)
    token = create_token(user)
    payload = jwt.decode(
        token,
        auth_module.JWT_SECRET,
        algorithms=[auth_module.JWT_ALGORITHM],
        options={"verify_exp": False, "verify_aud": False},
    )
    after = datetime.now(timezone.utc)

    assert isinstance(payload["exp"], (int, float))
    expires_at = datetime.fromtimestamp(float(payload["exp"]), timezone.utc)
    assert expires_at >= before + timedelta(hours=auth_module.JWT_EXPIRY_HOURS) - timedelta(seconds=1)
    assert expires_at <= after + timedelta(hours=auth_module.JWT_EXPIRY_HOURS) + timedelta(seconds=1)


def test_create_token_preserves_casdoor_provider_context(user_db: UserDB) -> None:
    user = user_db.create("alice", "secret")

    token = create_token(
        user,
        auth_type="casdoor",
        provider_token="casdoor-access-token-123",
    )
    payload = jwt.decode(
        token,
        auth_module.JWT_SECRET,
        algorithms=[auth_module.JWT_ALGORITHM],
        options={"verify_exp": False, "verify_aud": False},
    )

    # 跨 app SSO：type 统一为 "login"，casdoor 上下文用独立字段 provider/provider_token 保留
    assert payload["type"] == "login"
    assert payload["provider"] == "casdoor"
    assert payload["provider_token"] == "casdoor-access-token-123"


def test_session_cookie_uses_one_week_max_age() -> None:
    assert app_module.SESSION_MAX_AGE_SECONDS == 60 * 60 * 24 * 7


def test_verify_rejects_oauth_user(user_db: UserDB) -> None:
    user_db.create_oauth_user("alice", "https://example.com/alice.png")

    assert user_db.verify("alice", "secret") is None


def test_ensure_casdoor_user_reuses_same_subject(user_db: UserDB) -> None:
    first = user_db.ensure_casdoor_user(
        "casdoor-sub-1",
        "alice",
        "https://example.com/alice.png",
    )
    second = user_db.ensure_casdoor_user(
        "casdoor-sub-1",
        "alice-renamed",
        "https://example.com/alice-new.png",
    )

    with user_db._connection() as conn:
        oauth_row = conn.execute(
            """
            SELECT provider, provider_user_id, provider_username, avatar_url
            FROM oauth_accounts
            WHERE provider = ? AND provider_user_id = ?
            """,
            ("casdoor", "casdoor-sub-1"),
        ).fetchone()

    assert first.id == "casdoor-sub-1"
    assert second.id == first.id
    assert second.username == "alice-renamed"
    assert second.avatar_url == "https://example.com/alice-new.png"
    assert oauth_row == (
        "casdoor",
        "casdoor-sub-1",
        "alice-renamed",
        "https://example.com/alice-new.png",
    )


def test_ensure_unique_username(user_db: UserDB, monkeypatch: pytest.MonkeyPatch) -> None:
    user_db.create("alice", "secret")
    monkeypatch.setattr(auth_module.secrets, "token_hex", lambda _: "abcd")

    username = user_db.ensure_unique_username("alice")

    assert username == "alice_abcd"




def test_user_db_and_vibe_store_interleaved_access_on_same_db_file(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    db_path = workspace / ".sessions.db"
    index = SessionIndex(workspace)

    connect_ids: set[int] = set()
    connect_lock = threading.Lock()
    stdlib_connect = sqlite3.connect

    def tracking_connect(*args, **kwargs):
        conn = stdlib_connect(*args, **kwargs)
        with connect_lock:
            connect_ids.add(id(conn))
        return conn

    monkeypatch.setattr(auth_module.sqlite3, "connect", tracking_connect)
    monkeypatch.setattr(vibe_store_module.sqlite3, "connect", tracking_connect)

    user_db = UserDB(db_path)
    vibe_store = VibeCodingConfigStore(db_path)
    user = user_db.create("shared-db-user", "secret")
    index.create("session-1", "vibe", user_id=user.id)
    vibe_store.create(
        "session-1",
        "demo",
        "basic-app",
        test_port=21001,
        test_service="svc",
    )

    barrier = threading.Barrier(5)
    errors: list[BaseException] = []

    def worker(fn) -> None:
        try:
            barrier.wait()
            for _ in range(20):
                fn()
        except BaseException as exc:  # pragma: no cover - failure collection path
            errors.append(exc)

    threads = [
        threading.Thread(target=worker, args=(lambda: user_db.get_by_id(user.id),)),
        threading.Thread(target=worker, args=(lambda: user_db.verify("shared-db-user", "secret"),)),
        threading.Thread(target=worker, args=(lambda: user_db.update_avatar(user.id, "https://example.com/a.png"),)),
        threading.Thread(target=worker, args=(lambda: vibe_store.get("session-1"),)),
        threading.Thread(target=worker, args=(lambda: vibe_store.list_for_user(user.id),)),
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert errors == []
    assert len(connect_ids) >= 5


def test_vibe_store_with_injected_connection_does_not_deadlock(tmp_path: Path) -> None:
    db_path = tmp_path / "shared.db"
    conn = sqlite3.connect(str(db_path), check_same_thread=False)
    store = VibeCodingConfigStore(db_path, conn=conn)

    worker_done = threading.Event()
    errors: list[BaseException] = []

    def worker() -> None:
        try:
            store.create(
                "session-deadlock",
                "demo",
                "basic-app",
                test_port=21002,
            )
        except BaseException as exc:  # pragma: no cover - failure collection path
            errors.append(exc)
        finally:
            worker_done.set()

    thread = threading.Thread(target=worker)
    thread.start()
    thread.join(timeout=1.0)

    assert worker_done.is_set(), "create() with injected conn should not deadlock"
    assert errors == []
    conn.close()


def test_avatar_url_in_responses(user_db: UserDB, client: TestClient) -> None:
    user = user_db.ensure_casdoor_user(
        "casdoor-avatar",
        "avatar-user",
        "https://example.com/avatar.png",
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
        "token": create_token(user),
        "auth_type": "local",
    }


def test_login_sets_auth_cookie(user_db: UserDB, client: TestClient) -> None:
    user_db.create("alice", "secret")

    response = client.post(
        "/api/auth/login",
        json={"username": "alice", "password": "secret"},
    )

    assert response.status_code == 200
    assert response.cookies.get(TOKEN_COOKIE_NAME) == response.json()["token"]
    set_cookie = response.headers["set-cookie"]
    assert f"{TOKEN_COOKIE_NAME}=" in set_cookie
    assert "HttpOnly" in set_cookie
    assert "Path=/" in set_cookie
    assert "SameSite=lax" in set_cookie
    assert "Secure" not in set_cookie


def test_login_sets_secure_auth_cookie_for_https_requests(
    user_db: UserDB,
    app: FastAPI,
) -> None:
    user_db.create("alice", "secret")

    with TestClient(app, base_url="https://testserver") as https_client:
        response = https_client.post(
            "/api/auth/login",
            json={"username": "alice", "password": "secret"},
        )

    assert response.status_code == 200
    assert response.cookies.get(TOKEN_COOKIE_NAME) == response.json()["token"]
    assert "Secure" in response.headers["set-cookie"]


def test_logout_clears_auth_cookie(client: TestClient) -> None:
    client.cookies.set(TOKEN_COOKIE_NAME, "stale-token")

    response = client.post("/api/auth/logout")

    assert response.status_code == 200
    set_cookie = response.headers["set-cookie"]
    assert f"{TOKEN_COOKIE_NAME}=" in set_cookie
    assert "Max-Age=0" in set_cookie
    assert "Secure" not in set_cookie


def test_logout_clears_secure_auth_cookie_for_https_requests(app: FastAPI) -> None:
    with TestClient(app, base_url="https://testserver") as https_client:
        https_client.cookies.set(TOKEN_COOKIE_NAME, "stale-token")
        response = https_client.post("/api/auth/logout")

    assert response.status_code == 200
    set_cookie = response.headers["set-cookie"]
    assert f"{TOKEN_COOKIE_NAME}=" in set_cookie
    assert "Max-Age=0" in set_cookie
    assert "Secure" in set_cookie


def test_me_accepts_cookie_fallback(user_db: UserDB, client: TestClient) -> None:
    user = user_db.create("alice", "secret")
    token = create_token(user)
    client.cookies.set(TOKEN_COOKIE_NAME, token)

    response = client.get("/api/auth/me")

    assert response.status_code == 200
    assert response.json() == {
        "id": user.id,
        "username": user.username,
        "avatar_url": user.avatar_url,
        "token": token,
        "auth_type": "local",
    }


def test_bearer_token_precedes_cookie_fallback(user_db: UserDB, client: TestClient) -> None:
    bearer_user = user_db.create("bearer-user", "secret")
    cookie_user = user_db.create("cookie-user", "secret")
    bearer_token = create_token(bearer_user)
    cookie_token = create_token(cookie_user)
    client.cookies.set(TOKEN_COOKIE_NAME, cookie_token)

    response = client.get(
        "/api/auth/me",
        headers={"Authorization": f"Bearer {bearer_token}"},
    )

    assert response.status_code == 200
    assert response.json()["id"] == bearer_user.id
    assert response.json()["token"] == bearer_token


def test_extract_token_prioritizes_query_before_cookie() -> None:
    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/",
            "scheme": "http",
            "server": ("testserver", 80),
            "client": ("testclient", 50000),
            "headers": [(b"cookie", f"{TOKEN_COOKIE_NAME}=cookie-token".encode())],
            "query_string": b"token=query-token",
        }
    )

    assert deps_module._extract_token(request, allow_query_token=True) == "query-token"


def test_disable_password_auth(
    user_db: UserDB, client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    del user_db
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


def test_consumer_providers_returns_authorize_base_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        oauth_consumer_routes,
        "get_registered_providers",
        lambda: ["casdoor"],
    )
    monkeypatch.setenv("OAUTH_CALLBACK_BASE_URL", "http://localhost:8020")

    app = FastAPI()
    app.add_middleware(SessionMiddleware, secret_key="test-secret")
    app.include_router(oauth_consumer_routes.router)

    with TestClient(app) as test_client:
        response = test_client.get("/api/auth/oauth/providers")

    assert response.status_code == 200
    assert response.json() == {
        "providers": ["casdoor"],
        "password_enabled": True,
        "authorize_base_url": "http://localhost:8020",
    }


def test_register_providers_uses_casdoor_oidc_metadata_and_client_secret_post(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[dict[str, object]] = []

    monkeypatch.setenv("CASDOOR_ISSUER_URL", "https://casdoor.example.test")
    monkeypatch.setenv("CASDOOR_CLIENT_ID", "client-id")
    monkeypatch.setenv("CASDOOR_CLIENT_SECRET", "client-secret")
    monkeypatch.setattr(oauth_consumer_providers.oauth, "create_client", lambda name: None)
    monkeypatch.setattr(
        oauth_consumer_providers.oauth,
        "register",
        lambda **kwargs: calls.append(kwargs),
    )

    providers = oauth_consumer_providers.register_providers()

    assert providers == ["casdoor"]
    assert calls == [
        {
            "name": "casdoor",
            "client_id": "client-id",
            "client_secret": "client-secret",
            "server_metadata_url": (
                "https://casdoor.example.test/.well-known/openid-configuration"
            ),
            "client_kwargs": {
                "scope": "openid profile email",
                "token_endpoint_auth_method": "client_secret_post",
            },
        }
    ]


def test_consumer_authorize_rejects_untrusted_redirect_uri(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dummy = _DummyOAuthClient()
    monkeypatch.setattr(
        oauth_consumer_routes,
        "get_registered_providers",
        lambda: ["casdoor"],
    )
    monkeypatch.setattr(
        oauth_consumer_routes.oauth,
        "create_client",
        lambda provider: dummy if provider == "casdoor" else None,
    )

    app = FastAPI()
    app.add_middleware(SessionMiddleware, secret_key="test-secret")
    app.include_router(oauth_consumer_routes.router)

    with TestClient(app) as test_client:
        response = test_client.get(
            "/api/auth/oauth/casdoor/authorize",
            params={"redirect_uri": "https://evil.example.com/callback"},
            follow_redirects=False,
        )

    assert response.status_code == 400
    assert response.json() == {"detail": "Untrusted redirect_uri"}


def test_consumer_authorize_includes_fixed_resource(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dummy = _DummyOAuthClient()
    monkeypatch.setattr(
        oauth_consumer_routes,
        "get_registered_providers",
        lambda: ["casdoor"],
    )
    monkeypatch.setattr(
        oauth_consumer_routes.oauth,
        "create_client",
        lambda provider: dummy if provider == "casdoor" else None,
    )
    monkeypatch.setenv("OAUTH_CALLBACK_BASE_URL", "http://localhost:8020")

    response = client.get(
        "/api/auth/oauth/casdoor/authorize",
        params={"redirect_uri": "http://localhost:5927/auth/callback/casdoor"},
        follow_redirects=False,
    )

    assert response.status_code == 307
    assert dummy.authorize_calls
    assert dummy.authorize_calls[0] == {
        "redirect_uri": "http://localhost:8020/api/auth/oauth/casdoor/callback",
        "state": dummy.authorize_calls[0]["state"],
    }


def test_oauth_callback_returns_local_jwt_after_casdoor_login(
    user_db: UserDB,
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    del user_db
    dummy = _DummyOAuthClient(
        userinfo={
            "sub": "casdoor-sub-9",
            "preferred_username": "casdoor-user",
            "picture": "https://example.com/casdoor.png",
        },
        access_token="casdoor-access-token-9",
    )
    monkeypatch.setattr(
        oauth_consumer_routes,
        "get_registered_providers",
        lambda: ["casdoor"],
    )
    monkeypatch.setattr(
        oauth_consumer_routes.oauth,
        "create_client",
        lambda provider: dummy if provider == "casdoor" else None,
    )

    state = _authorize_callback_flow(client)
    callback_response = client.get(
        "/api/auth/oauth/casdoor/callback",
        params={"state": state, "code": "test-code"},
        follow_redirects=False,
    )

    assert callback_response.status_code == 302
    assert callback_response.cookies.get(TOKEN_COOKIE_NAME) is not None
    location = callback_response.headers["location"]
    parsed = urlsplit(location)
    query = parse_qs(parsed.query)
    assert parsed.scheme == "http"
    assert parsed.netloc == "localhost:5927"
    assert parsed.path == "/auth/callback/casdoor"
    assert query["next"] == ["/workbench"]
    assert len(query["token"]) == 1
    assert dummy.callback_calls == [{}]

    returned_token = query["token"][0]
    assert returned_token != "casdoor-access-token-9"
    assert callback_response.cookies.get(TOKEN_COOKIE_NAME) == returned_token
    assert "Secure" not in callback_response.headers["set-cookie"]

    payload = jwt.decode(
        returned_token,
        auth_module.JWT_SECRET,
        algorithms=[auth_module.JWT_ALGORITHM],
        options={"verify_exp": False, "verify_aud": False},
    )
    assert payload["sub"] == "casdoor-sub-9"
    assert payload["username"] == "casdoor-user"
    assert payload["type"] == "login"
    assert payload["provider"] == "casdoor"
    assert payload["provider_token"] == "casdoor-access-token-9"

    user = deps_module.get_user_db().get_by_id("casdoor-sub-9")
    assert user is not None
    assert user.username == "casdoor-user"
    assert user.avatar_url == "https://example.com/casdoor.png"


def test_oauth_callback_sets_secure_auth_cookie_for_https_requests(
    user_db: UserDB,
    app: FastAPI,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    del user_db
    dummy = _DummyOAuthClient(
        userinfo={
            "sub": "casdoor-sub-https",
            "preferred_username": "casdoor-https-user",
            "picture": "https://example.com/casdoor-https.png",
        },
        access_token="casdoor-access-token-https",
    )
    monkeypatch.setattr(
        oauth_consumer_routes,
        "get_registered_providers",
        lambda: ["casdoor"],
    )
    monkeypatch.setattr(
        oauth_consumer_routes.oauth,
        "create_client",
        lambda provider: dummy if provider == "casdoor" else None,
    )

    with TestClient(app, base_url="https://testserver") as https_client:
        state = _authorize_callback_flow(https_client)
        callback_response = https_client.get(
            "/api/auth/oauth/casdoor/callback",
            params={"state": state, "code": "test-code"},
            follow_redirects=False,
        )

    assert callback_response.status_code == 302
    assert callback_response.cookies.get(TOKEN_COOKIE_NAME) is not None
    assert "Secure" in callback_response.headers["set-cookie"]


def test_oauth_callback_uses_email_when_username_claims_are_missing(
    user_db: UserDB,
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    del user_db
    dummy = _DummyOAuthClient(
        userinfo={
            "sub": "casdoor-email-user",
            "email": "alice@example.com",
        },
        access_token="casdoor-access-token-email",
    )
    monkeypatch.setattr(
        oauth_consumer_routes,
        "get_registered_providers",
        lambda: ["casdoor"],
    )
    monkeypatch.setattr(
        oauth_consumer_routes.oauth,
        "create_client",
        lambda provider: dummy if provider == "casdoor" else None,
    )

    state = _authorize_callback_flow(client)
    callback_response = client.get(
        "/api/auth/oauth/casdoor/callback",
        params={"state": state, "code": "test-code"},
        follow_redirects=False,
    )

    assert callback_response.status_code == 302
    user = deps_module.get_user_db().get_by_id("casdoor-email-user")
    assert user is not None
    assert user.username == "alice@example.com"


def test_oauth_callback_hides_internal_error_details(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dummy = _DummyOAuthClient(callback_error=RuntimeError("sensitive casdoor failure"))
    monkeypatch.setattr(
        oauth_consumer_routes,
        "get_registered_providers",
        lambda: ["casdoor"],
    )
    monkeypatch.setattr(
        oauth_consumer_routes.oauth,
        "create_client",
        lambda provider: dummy if provider == "casdoor" else None,
    )

    state = _authorize_callback_flow(client)
    callback_response = client.get(
        "/api/auth/oauth/casdoor/callback",
        params={"state": state, "code": "test-code"},
        follow_redirects=False,
    )

    assert callback_response.status_code == 302
    query = parse_qs(urlsplit(callback_response.headers["location"]).query)
    assert query["error"] == ["统一登录失败，请重试"]
    assert "sensitive" not in callback_response.headers["location"]


def test_resolve_authenticated_user_accepts_local_jwt(user_db: UserDB) -> None:
    user = user_db.create("alice", "secret")

    auth_user = auth_module.resolve_authenticated_user(create_token(user), user_db)

    assert auth_user is not None
    assert auth_user.user_id == user.id
    assert auth_user.username == "alice"
    assert auth_user.auth_type == "local"


def test_resolve_authenticated_user_creates_missing_local_user_from_jwt(user_db: UserDB) -> None:
    token = jwt.encode(
        {
            "sub": "cross-app-user-1",
            "username": "cross-app-alice",
            "exp": datetime.now(timezone.utc) + timedelta(hours=1),
        },
        auth_module.JWT_SECRET,
        algorithm=auth_module.JWT_ALGORITHM,
    )

    auth_user = auth_module.resolve_authenticated_user(token, user_db)

    assert auth_user is not None
    assert auth_user.user_id == "cross-app-user-1"
    assert auth_user.username == "cross-app-alice"
    assert auth_user.avatar_url is None
    assert auth_user.auth_type == "local"

    created_user = user_db.get_by_id("cross-app-user-1")
    assert created_user is not None
    assert created_user.username == "cross-app-alice"
    assert created_user.avatar_url is None


def test_resolve_authenticated_user_accepts_casdoor_jwt(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        auth_module,
        "get_casdoor_token_verifier",
        lambda: _DummyCasdoorVerifier(
            {
                "casdoor-token": {
                    "sub": "casdoor-user-1",
                    "preferred_username": "casdoor-name",
                    "picture": "https://example.com/casdoor-name.png",
                }
            }
        ),
    )

    auth_user = auth_module.resolve_authenticated_user("casdoor-token", user_db)

    assert auth_user is not None
    assert auth_user.user_id == "casdoor-user-1"
    assert auth_user.username == "casdoor-name"
    assert auth_user.avatar_url == "https://example.com/casdoor-name.png"
    assert auth_user.auth_type == "casdoor"


def test_resolve_authenticated_user_accepts_provider_wrapped_casdoor_jwt(
    user_db: UserDB,
) -> None:
    user = user_db.ensure_casdoor_user(
        "casdoor-provider-user",
        "casdoor-name",
        "https://example.com/casdoor-name.png",
    )
    token = create_token(
        user,
        auth_type="casdoor",
        provider_token="casdoor-access-token-preserved",
    )

    auth_user = auth_module.resolve_authenticated_user(token, user_db)

    assert auth_user is not None
    assert auth_user.user_id == user.id
    assert auth_user.auth_type == "casdoor"
    assert auth_user.token == "casdoor-access-token-preserved"


def test_build_registry_auth_headers_prefers_resolved_casdoor_token() -> None:
    auth_user = auth_module.AuthenticatedUser(
        user_id="u1",
        username="alice",
        avatar_url=None,
        auth_type="casdoor",
        token="casdoor-access-token-preserved",
        claims={"sub": "u1"},
    )

    assert _build_registry_auth_headers(auth_user) == {
        "Authorization": "Bearer casdoor-access-token-preserved"
    }


def test_validate_casdoor_configuration_requires_complete_config(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("DISABLE_PASSWORD_AUTH", "true")
    monkeypatch.delenv("CASDOOR_ISSUER_URL", raising=False)
    monkeypatch.delenv("CASDOOR_CLIENT_ID", raising=False)
    monkeypatch.delenv("CASDOOR_CLIENT_SECRET", raising=False)

    with pytest.raises(ValueError, match="Casdoor configuration is required"):
        auth_module.validate_casdoor_configuration()


def test_casdoor_login_enabled_without_extra_env(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("CASDOOR_ISSUER_URL", "https://casdoor.example")
    monkeypatch.setenv("CASDOOR_CLIENT_ID", "client-id")
    monkeypatch.setenv("CASDOOR_CLIENT_SECRET", "client-secret")
    monkeypatch.delenv("DISABLE_PASSWORD_AUTH", raising=False)

    assert auth_module.casdoor_login_enabled() is True
    auth_module.validate_casdoor_configuration()
