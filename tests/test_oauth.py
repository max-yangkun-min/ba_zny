from __future__ import annotations

from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from fastapi import HTTPException, Request
import pytest

from blade_agent.server import auth_setup as auth_setup_module
from blade_agent.server.auth import AuthenticatedUser, UserDB
from blade_agent.server.deps import build_registry_auth_headers, get_current_user_id_with_query_token


def _authorize_callback_flow(client) -> str:
    authorize_response = client.get(
        "/api/auth/login",
        params={"next": "http://testserver/workbench"},
        follow_redirects=False,
    )
    assert authorize_response.status_code == 302
    return parse_qs(urlsplit(authorize_response.headers["location"]).query)["state"][0]


def test_create_oauth_user(user_db: UserDB) -> None:
    user = user_db.create_oauth_user("alice", "https://example.com/alice.png")

    import sqlalchemy as sa

    from blade_agent.server.db_models import AuthUser

    with user_db._session() as s:
        row = s.execute(
            sa.select(AuthUser.username, AuthUser.password_hash, AuthUser.avatar_url).where(
                AuthUser.id == user.id
            )
        ).first()

    assert tuple(row) == ("alice", "", "https://example.com/alice.png")
    assert user.avatar_url == "https://example.com/alice.png"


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

    import sqlalchemy as sa

    from blade_agent.server.db_models import OAuthAccount

    with user_db._session() as s:
        oauth_row = s.execute(
            sa.select(
                OAuthAccount.provider,
                OAuthAccount.provider_user_id,
                OAuthAccount.provider_username,
                OAuthAccount.avatar_url,
            ).where(
                OAuthAccount.provider == "casdoor", OAuthAccount.provider_user_id == "casdoor-sub-1"
            )
        ).first()

    assert first.id == "casdoor-sub-1"
    assert second.id == first.id
    assert second.username == "alice-renamed"
    assert second.avatar_url == "https://example.com/alice-new.png"
    assert tuple(oauth_row) == (
        "casdoor",
        "casdoor-sub-1",
        "alice-renamed",
        "https://example.com/alice-new.png",
    )


def test_me_accepts_cookie_fallback(client, auth_harness) -> None:
    token = auth_harness.issue_token(
        sub="casdoor-user-1",
        preferred_username="casdoor-user",
        picture="https://example.com/casdoor.png",
    )
    client.cookies.set(auth_harness.config.cookie.name, token)

    response = client.get("/api/auth/me")

    assert response.status_code == 200
    data = response.json()
    assert data["id"] == "casdoor-user-1"
    assert data["username"] == "casdoor-user"
    assert data["display_name"] == "casdoor-user"
    assert data["avatar_url"] == "https://example.com/casdoor.png"
    assert data["token"] == token
    assert data["auth_type"] == "casdoor"


@pytest.mark.parametrize(
    "admin_claims",
    [
        {"is_admin": True},
        {"is_admin": False, "roles": ["superadmin"]},
    ],
)
def test_me_syncs_bo_admin_claims(client, auth_harness, user_db, admin_claims) -> None:
    user_db.grant_admin("existing-admin", source="manual")
    regular_token = auth_harness.issue_token(sub="regular-user", preferred_username="regular-user")
    assert client.get(
        "/api/auth/me", headers={"Authorization": f"Bearer {regular_token}"}
    ).json()["is_admin"] is False

    admin_token = auth_harness.issue_token(
        sub="bo-admin",
        preferred_username="bo-admin",
        extra_claims=admin_claims,
    )
    response = client.get(
        "/api/auth/me", headers={"Authorization": f"Bearer {admin_token}"}
    )

    assert response.status_code == 200
    assert response.json()["is_admin"] is True


def test_bearer_token_precedes_cookie_fallback(client, auth_harness) -> None:
    bearer_token = auth_harness.issue_token(sub="bearer-user", preferred_username="from-bearer")
    cookie_token = auth_harness.issue_token(sub="cookie-user", preferred_username="from-cookie")
    client.cookies.set(auth_harness.config.cookie.name, cookie_token)

    response = client.get(
        "/api/auth/me",
        headers={"Authorization": f"Bearer {bearer_token}"},
    )

    assert response.status_code == 200
    assert response.json()["id"] == "bearer-user"
    assert response.json()["token"] == bearer_token


def test_me_rejects_invalid_cookie_and_clears_it(client, auth_harness) -> None:
    client.cookies.set(auth_harness.config.cookie.name, "legacy-hs256-token")

    response = client.get("/api/auth/me")

    assert response.status_code == 401
    assert response.json() == {"detail": "Unauthorized"}
    assert f"{auth_harness.config.cookie.name}=" in response.headers["set-cookie"]
    assert "Max-Age=0" in response.headers["set-cookie"]


def test_auth_providers_returns_shared_router_shape(client) -> None:
    response = client.get("/api/auth/providers")

    assert response.status_code == 200
    assert response.json() == {
        "providers": [{"name": "casdoor", "authorize_url": "/api/auth/login"}],
        "password_enabled": False,
    }


@pytest.mark.casdoor_real_flow
def test_login_redirects_to_casdoor(client, auth_harness) -> None:
    response = client.get(
        "/api/auth/login",
        params={"next": "http://testserver/workbench"},
        follow_redirects=False,
    )

    assert response.status_code == 302
    query = parse_qs(urlsplit(response.headers["location"]).query)
    assert query["redirect_uri"] == ["http://testserver/api/auth/oauth/casdoor/callback"]
    assert query["scope"] == ["openid profile email"]


def test_login_rejects_untrusted_redirect(client) -> None:
    response = client.get(
        "/api/auth/login",
        params={"next": "https://evil.example/steal"},
        follow_redirects=False,
    )

    assert response.status_code == 400
    assert response.json() == {"detail": "next origin is not allowed"}


@pytest.mark.casdoor_real_flow
def test_callback_sets_cookie_and_redirects(client, auth_harness) -> None:
    access_token = auth_harness.issue_token(
        sub="casdoor-sub-9",
        preferred_username="casdoor-user",
        picture="https://example.com/casdoor.png",
    )
    auth_harness.register_code("test-code", access_token)

    state = _authorize_callback_flow(client)
    callback_response = client.get(
        "/api/auth/oauth/casdoor/callback",
        params={"state": state, "code": "test-code"},
        follow_redirects=False,
    )

    assert callback_response.status_code == 302
    assert callback_response.headers["location"] == "http://testserver/workbench"
    assert callback_response.cookies.get(auth_harness.config.cookie.name) == access_token

    me_response = client.get("/api/auth/me")
    assert me_response.status_code == 200
    assert me_response.json()["id"] == "casdoor-sub-9"
    assert me_response.json()["username"] == "casdoor-user"


@pytest.mark.casdoor_real_flow
def test_callback_uses_email_when_username_claims_are_missing(client, auth_harness) -> None:
    access_token = auth_harness.issue_token(
        sub="casdoor-email-user",
        email="alice@example.com",
    )
    auth_harness.register_code("email-code", access_token)

    state = _authorize_callback_flow(client)
    callback_response = client.get(
        "/api/auth/oauth/casdoor/callback",
        params={"state": state, "code": "email-code"},
        follow_redirects=False,
    )

    assert callback_response.status_code == 302
    me_response = client.get("/api/auth/me")
    assert me_response.status_code == 200
    assert me_response.json()["username"] == "alice@example.com"


@pytest.mark.casdoor_real_flow
def test_callback_hides_internal_error_details(client) -> None:
    state = _authorize_callback_flow(client)
    callback_response = client.get(
        "/api/auth/oauth/casdoor/callback",
        params={"state": state, "code": "bad-code"},
        follow_redirects=False,
    )

    assert callback_response.status_code == 500
    assert callback_response.json() == {"detail": "bad authorization code"}


@pytest.mark.asyncio
async def test_authenticate_request_passes_central_session_client(monkeypatch) -> None:
    captured: dict[str, object] = {}

    async def fake_authenticate_request(*args, session_client=None, **kwargs):
        captured.update(kwargs)
        captured["session_client"] = session_client
        return None

    monkeypatch.setattr(
        auth_setup_module,
        "sdk_authenticate_request",
        fake_authenticate_request,
    )
    auth_setup_module.init_auth(UserDB(Path("/tmp/test-central-session-client.db")))
    auth = auth_setup_module.get_auth()
    expected_session_client = object()
    auth._session = expected_session_client
    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/api/auth/me",
            "scheme": "http",
            "server": ("testserver", 80),
            "client": ("testclient", 50000),
            "headers": [],
            "query_string": b"",
        }
    )

    with pytest.raises(HTTPException) as exc_info:
        await auth_setup_module.authenticate_request(request)

    assert exc_info.value.status_code == 401
    assert captured["pat_manager"] is auth._pat
    assert captured["session_client"] is expected_session_client


@pytest.mark.asyncio
async def test_query_token_precedes_cookie(auth_harness) -> None:
    query_token = auth_harness.issue_token(sub="query-user", preferred_username="query-user")
    cookie_token = auth_harness.issue_token(sub="cookie-user", preferred_username="cookie-user")
    auth_setup_module.init_auth(UserDB(Path("/tmp/test-query-token.db")))
    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/api/files",
            "scheme": "http",
            "server": ("testserver", 80),
            "client": ("testclient", 50000),
            "headers": [(b"cookie", f"blade_token={cookie_token}".encode())],
            "query_string": f"token={query_token}".encode(),
        }
    )

    user_id = await get_current_user_id_with_query_token(request)

    assert user_id == "query-user"


def _connection_scope(*, headers: list[tuple[bytes, bytes]], query: bytes = b"") -> dict:
    return {
        "type": "http",
        "method": "POST",
        "path": "/proxy/session-1/21030/api/t/create",
        "scheme": "http",
        "server": ("testserver", 80),
        "client": ("testclient", 50000),
        "headers": headers,
        "query_string": query,
    }


@pytest.mark.asyncio
async def test_ignore_bearer_header_falls_back_to_cookie(auth_harness, tmp_path) -> None:
    """应用自己的 Bearer 不该盖住平台 cookie。

    应用代理路由上 Authorization 属于上游应用(PocketBase 之类自带鉴权的应用每个
    请求都带),它验不过 Casdoor 是正常的;平台要认的是自己种的 cookie。
    """
    cookie_token = auth_harness.issue_token(sub="cookie-user", preferred_username="cookie-user")
    auth_setup_module.init_auth(UserDB(tmp_path / "ignore-bearer.db"))
    headers = [
        (b"authorization", b"Bearer pocketbase.app.token"),
        (b"cookie", f"blade_token={cookie_token}".encode()),
    ]

    # 不带开关:SDK 先读 Authorization,读到就不再看 cookie —— 这就是线上那个 401。
    with pytest.raises(HTTPException) as exc_info:
        await auth_setup_module.authenticate_request(Request(_connection_scope(headers=headers)))
    assert exc_info.value.status_code == 401

    authenticated = await auth_setup_module.authenticate_request(
        Request(_connection_scope(headers=headers)), ignore_bearer_header=True
    )

    assert authenticated.user_id == "cookie-user"
    assert authenticated.token == cookie_token


@pytest.mark.asyncio
async def test_ignore_bearer_header_still_requires_a_credential(auth_harness, tmp_path) -> None:
    """摘掉 Authorization 不等于放行:没有 cookie 仍然 401。"""
    auth_setup_module.init_auth(UserDB(tmp_path / "ignore-bearer-anon.db"))
    scope = _connection_scope(headers=[(b"authorization", b"Bearer pocketbase.app.token")])

    with pytest.raises(HTTPException) as exc_info:
        await auth_setup_module.authenticate_request(
            Request(scope), ignore_bearer_header=True
        )

    assert exc_info.value.status_code == 401


@pytest.mark.asyncio
async def test_ignore_bearer_header_keeps_request_state_on_original(
    auth_harness, tmp_path
) -> None:
    """摘头用的是同源视图,SDK 写回的鉴权结果要落在原请求上,不能丢在临时对象里。"""
    cookie_token = auth_harness.issue_token(sub="state-user", preferred_username="state-user")
    auth_setup_module.init_auth(UserDB(tmp_path / "ignore-bearer-state.db"))
    request = Request(
        _connection_scope(
            headers=[
                (b"authorization", b"Bearer pocketbase.app.token"),
                (b"cookie", f"blade_token={cookie_token}".encode()),
            ]
        )
    )

    await auth_setup_module.authenticate_request(request, ignore_bearer_header=True)

    assert request.state.blade_auth_token == cookie_token
    assert request.state.blade_auth_user is not None


def test_build_registry_auth_headers_uses_casdoor_token(monkeypatch) -> None:
    from blade_agent.server import deps
    monkeypatch.setattr(deps, "_api_key_store", None)
    monkeypatch.setattr(deps, "_user_db", None)
    # get_registry_pat_for_user 还有两个模块级缓存字典（_pat_synced_tokens/
    # _pat_synced_at），按 user_id 记账、不受上面两个 monkeypatch 影响——同一个
    # pytest-xdist worker 里，只要有另一个测试用同一个 user_id（"u1" 是这个仓库
    # 测试里很常见的占位 id）真的跑过一次 get_registry_pat_for_user 并同步到了
    # 一个 token，这里就会读到那条缓存、提前从 recently_synced 分支返回，完全
    # 绕过这条测试想验证的"回退到 auth_user.token"路径，断言值也会变成别的测试
    # 同步进去的 token 而不是这里期望的 casdoor-access-token（真实在 CI 里
    # 复现过，本地单独跑这个文件因为只有它自己不会触发，跟着完整套件跑、又
    # 恰好和某个用过 "u1" 的测试分到同一个 worker 才会踩到）。清空这两个缓存
    # 字典，让测试不依赖"哪些测试恰好在同一个 worker 里跑过"这种执行顺序。
    monkeypatch.setattr(deps, "_pat_synced_tokens", {})
    monkeypatch.setattr(deps, "_pat_synced_at", {})

    auth_user = AuthenticatedUser(
        user_id="u1",
        username="alice",
        avatar_url=None,
        token="casdoor-access-token",
        claims={"sub": "u1"},
    )

    assert build_registry_auth_headers(auth_user) == {
        "Authorization": "Bearer casdoor-access-token"
    }
