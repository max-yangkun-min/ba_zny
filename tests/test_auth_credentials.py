"""Approved D2/D3: source-independent rejection and dependency failure semantics."""
from types import SimpleNamespace

import httpx
import pytest
from blade_auth_client import AuthConfig, CasdoorClaims
from blade_auth_client.errors import InvalidTokenError
from blade_auth_client.pat import PersonalAccessTokenManager
from fastapi import HTTPException
from starlette.requests import Request

from blade_agent.server import auth_setup, deps


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


@pytest.mark.asyncio
@pytest.mark.parametrize("source", ["bearer", "query", "cookie"])
@pytest.mark.parametrize("kind", ["legacy", "revoked", "external", "busy"])
async def test_shared_http_identity_rules(monkeypatch, source, kind):
    config = AuthConfig(oauth={"client_id": "ba", "client_secret": "test", "internal_endpoint": "http://oauth"})
    token = "sk-blade-old" if kind == "legacy" else "sk-blade-v3-test"
    user = SimpleNamespace(id="ba-user", username="name", avatar_url=None)
    async def verify(value):
        if kind == "busy":
            raise auth_setup.AuthDependencyUnavailable(503, "7")
        if value == "sk-blade-old":
            raise InvalidTokenError("legacy key")
        return user, CasdoorClaims(sub="external-sub")
    async def license_check(value):
        pass
    monkeypatch.setattr(auth_setup, "get_auth", lambda: SimpleNamespace(config=config))
    monkeypatch.setattr(auth_setup, "verify_and_provision", verify)
    monkeypatch.setattr(auth_setup, "enforce_license", license_check)
    monkeypatch.setattr(deps, "get_api_key_store", lambda: SimpleNamespace(
        is_revoked_plaintext=lambda value: kind == "revoked",
    ))
    headers = [(b"cookie", f"{config.cookie.name}={token if source == 'cookie' else 'other-user'}".encode())]
    if source == "bearer":
        headers.append((b"authorization", f"Bearer {token}".encode()))
    request = Request({"type": "http", "method": "GET", "path": "/api/sessions/x/files/a",
                       "headers": headers, "query_string": f"token={token}".encode() if source == "query" else b""})
    if kind == "external":
        authenticated = await auth_setup.authenticate_request(request, allow_query_token=True)
        assert authenticated.user_id == "ba-user"
        assert authenticated.token == token
        assert request.state.blade_auth_token == token
        assert request.state.blade_auth_source == source
    else:
        with pytest.raises(HTTPException) as error:
            await auth_setup.authenticate_request(request, allow_query_token=True)
        assert not getattr(request.state, "blade_auth_token", None)
        assert not getattr(request.state, "credential_purpose", None)
        assert error.value.status_code == (503 if kind == "busy" else 401)
        headers = {k.lower(): v for k, v in (error.value.headers or {}).items()}
        assert ("set-cookie" in headers) == (source == "cookie" and kind != "busy")
        if kind == "busy":
            assert headers["retry-after"] == "7"


@pytest.mark.parametrize("header", [b"Bearer", b" bearer  ", b"BEARER\t"])
def test_empty_explicit_bearer_never_uses_cookie(header):
    config = AuthConfig(oauth={"client_id": "ba", "client_secret": "test", "internal_endpoint": "http://oauth"})
    request = Request({"type": "http", "headers": [(b"authorization", header),
                      (b"cookie", f"{config.cookie.name}=other-user".encode())]})
    with pytest.raises(HTTPException) as error:
        auth_setup.select_request_credential(request, config)
    assert error.value.status_code == 401
    assert not error.value.headers


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [429, 503])
async def test_sdk_pat_preserves_retry_after(status):
    config = AuthConfig(oauth={"client_id": "ba", "client_secret": "test", "internal_endpoint": "http://oauth", "mock": False})
    async with httpx.AsyncClient(transport=httpx.MockTransport(
        lambda request: httpx.Response(status, headers={"Retry-After": "9"}),
    ), event_hooks={"response": [auth_setup._preserve_auth_upstream_error]}) as client:
        manager = PersonalAccessTokenManager(config, http_client=client)
        with pytest.raises(auth_setup.AuthDependencyUnavailable) as error:
            await manager.verify("sk-blade-v3-" + "a" * 32)
    assert error.value.status_code == status
    assert error.value.headers == {"Retry-After": "9"}


@pytest.mark.asyncio
async def test_sdk_remote_pat_cannot_accept_expired_payload():
    config = AuthConfig(oauth={"client_id": "ba", "client_secret": "test", "internal_endpoint": "http://oauth", "mock": False})
    async with httpx.AsyncClient(transport=httpx.MockTransport(
        lambda request: httpx.Response(200, json={"sub": "user", "typ": "pat", "exp": 1}),
    ), event_hooks={"response": [auth_setup._preserve_auth_upstream_error]}) as client:
        manager = PersonalAccessTokenManager(config, http_client=client)
        with pytest.raises(InvalidTokenError):
            await manager.verify("sk-blade-v3-" + "a" * 32)


@pytest.mark.asyncio
async def test_upstream_hook_preserves_jwt_revocation_fail_open():
    response = httpx.Response(503, request=httpx.Request("POST", "http://oauth/oauth/introspect"))
    await auth_setup._preserve_auth_upstream_error(response)


@pytest.mark.asyncio
async def test_user_transaction_busy_remains_retryable(monkeypatch):
    async def verify(token):
        return CasdoorClaims(sub="user")
    async def provision(claims):
        raise HTTPException(503, "User transaction busy", headers={"Retry-After": "1"})
    monkeypatch.setattr(auth_setup, "_auth", SimpleNamespace(verify=verify, provision=provision))
    monkeypatch.setattr(auth_setup, "_verify_provision_inflight", {})
    with pytest.raises(auth_setup.AuthDependencyUnavailable) as error:
        await auth_setup.verify_and_provision("token")
    assert error.value.status_code == 503
    assert error.value.headers == {"Retry-After": "1"}


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [
    [], {"typ": "jwt", "sub": "user"}, {"typ": "pat", "sub": 1},
    {"typ": "pat", "sub": " "}, {"typ": "pat", "sub": "user", "exp": "later"},
    {"typ": "pat", "sub": "user", "exp": None},
    {"typ": "pat", "sub": "user", "exp": True},
    {"typ": "pat", "sub": "user", "exp": 0},
    {"typ": "pat", "sub": "user", "exp": 10**400},
], ids=["array", "type", "numeric-sub", "blank-sub", "string-exp", "null-exp", "bool-exp", "zero-exp", "overflow-exp"])
async def test_invalid_central_pat_payload_is_dependency_failure(payload):
    response = httpx.Response(200, json=payload, request=httpx.Request("GET", "http://oauth/api/v1/pat/userinfo"))
    with pytest.raises(auth_setup.AuthDependencyUnavailable) as error:
        await auth_setup._preserve_auth_upstream_error(response)
    assert error.value.status_code == 502
    assert not error.value.headers


@pytest.mark.asyncio
async def test_sdk_remote_permanent_pat_accepts_missing_exp():
    config = AuthConfig(oauth={"client_id": "ba", "client_secret": "test", "internal_endpoint": "http://oauth", "mock": False})
    async with httpx.AsyncClient(transport=httpx.MockTransport(
        lambda request: httpx.Response(200, json={"sub": "user", "typ": "pat"}),
    ), event_hooks={"response": [auth_setup._preserve_auth_upstream_error]}) as client:
        manager = PersonalAccessTokenManager(config, http_client=client)
        claims = await manager.verify("sk-blade-v3-" + "a" * 32)
    assert claims == {"sub": "user", "typ": "pat"}


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["pat", "jwt"])
@pytest.mark.parametrize("failure", ["network", 429, 503])
async def test_sdk_network_and_jwks_overload_mapping(monkeypatch, kind, failure):
    import base64
    import json
    from blade_auth_client import BladeAuth

    config = AuthConfig(oauth={"client_id": "ba", "client_secret": "test", "internal_endpoint": "http://oauth"})
    header = base64.urlsafe_b64encode(json.dumps({"alg": "RS256", "kid": "test"}).encode()).rstrip(b"=").decode()
    token = "sk-blade-v3-" + "a" * 32 if kind == "pat" else header + ".e30.c2ln"

    def respond(request):
        if failure == "network":
            raise httpx.ConnectError("test network unavailable", request=request)
        return httpx.Response(failure, headers={"Retry-After": "6"})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(respond),
        event_hooks={"response": [auth_setup._preserve_auth_upstream_error]},
    ) as client:
        auth = BladeAuth(config, provisioner=SimpleNamespace(), http_client=client)
        monkeypatch.setattr(auth_setup, "_auth", auth)
        monkeypatch.setattr(auth_setup, "_verify_provision_inflight", {})
        request = Request({"type": "http", "method": "GET", "path": "/api/sessions", "query_string": b"",
                           "headers": [(b"cookie", f"{config.cookie.name}={token}".encode())]})
        monkeypatch.setattr(deps, "get_api_key_store", lambda: SimpleNamespace(is_revoked_plaintext=lambda value: False))
        with pytest.raises(auth_setup.AuthDependencyUnavailable) as error:
            await auth_setup.authenticate_request(request)
    assert error.value.status_code == (502 if failure == "network" else failure)
    headers = {k.lower(): v for k, v in (error.value.headers or {}).items()}
    assert "set-cookie" not in headers
    if failure != "network":
        assert headers["retry-after"] == "6"


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["revoked", "busy", "unexpected"])
async def test_real_me_route_preserves_auth_failure(tmp_path, monkeypatch, auth_harness, failure):
    from blade_agent.server import app as app_module

    (tmp_path / "skills").mkdir()
    (tmp_path / "workspace").mkdir()
    app = app_module.create_app(workspace=tmp_path / "workspace")

    async def verify(token):
        if failure == "busy":
            raise auth_setup.AuthDependencyUnavailable(503, "4")
        raise RuntimeError("test user database failure")

    monkeypatch.setattr(auth_setup, "verify_and_provision", verify)
    monkeypatch.setattr(deps, "get_api_key_store", lambda: SimpleNamespace(is_revoked_plaintext=lambda token: True))
    token = "sk-blade-v3-revoked" if failure == "revoked" else "test-jwt"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/auth/me", headers={
            "Cookie": f"{auth_harness.config.cookie.name}={token}",
            "Origin": "https://client.example",
        })
    assert response.status_code == {"revoked": 401, "busy": 503, "unexpected": 500}[failure]
    assert ("set-cookie" in response.headers) == (failure == "revoked")
    if failure == "busy":
        assert response.headers["retry-after"] == "4"
        assert "retry-after" in response.headers["access-control-expose-headers"].lower()


@pytest.mark.parametrize("name", ["server", "box", "example", "mock"])
def test_shipped_oauth_templates_load_for_python(monkeypatch, name):
    from pathlib import Path

    root = Path(__file__).resolve().parents[1]
    monkeypatch.setenv("OAUTH_CONFIG_YAML_PATH", str(root / "configs" / f"oauth_config.{name}.yaml"))
    monkeypatch.setenv("BLADE_SERVICE_OAUTH_URL", "http://oauth.test")
    auth_setup.load_auth_config()


@pytest.mark.parametrize(("section", "leaf", "env", "value"), [
    ("oauth", "client_id", "CASDOOR_CLIENT_ID", "env-client"),
    ("cookie", "name", "COOKIE_NAME", "env-cookie"),
    ("verify", "revocation_check", "BLADE_AUTH_REVOCATION_CHECK", "online"),
])
@pytest.mark.parametrize("parent_null", [True, False], ids=["parent", "leaf"])
def test_legacy_environment_null_boundary(tmp_path, monkeypatch, section, leaf, env, value, parent_null):
    from pydantic import ValidationError

    raw = "" if section == "oauth" else "oauth:\n  client_id: ba\n  client_secret: test\n"
    raw += f"{section}: null\n" if parent_null else f"{section}:\n  {leaf}: null\n"
    if section == "oauth" and not parent_null:
        raw += "  client_secret: test\n"
    path = tmp_path / "oauth.yaml"
    path.write_text(raw)
    monkeypatch.setenv(env, value)
    monkeypatch.setenv("CASDOOR_CLIENT_SECRET", "test")
    if parent_null:
        config = AuthConfig.from_yaml(path)
        assert getattr(getattr(config, section), leaf) == value
    else:
        with pytest.raises(ValidationError):
            AuthConfig.from_yaml(path)


@pytest.mark.parametrize(("claim_name", "stored_name", "expected"), [
    ("刘扬", "旧姓名", "刘扬"),
    (None, "刘扬", "刘扬"),
    ("", "刘扬", "刘扬"),
    ("   ", "刘扬", "刘扬"),
    (None, None, "plain-user"),
])
@pytest.mark.parametrize("source", ["pat", "cookie"])
@pytest.mark.asyncio
async def test_pat_me_and_sdk_serializer_use_display_name(tmp_path, monkeypatch, auth_harness, source, claim_name, stored_name, expected):
    from blade_agent.server import app as app_module

    (tmp_path / "skills").mkdir()
    (tmp_path / "workspace").mkdir()
    app = app_module.create_app(workspace=tmp_path / "workspace")
    user_db = deps.get_user_db()
    username = "fs_on_example" if stored_name or claim_name else "plain-user"
    user = user_db.ensure_casdoor_user("name-user", username, display_name=stored_name)

    claims = CasdoorClaims(sub=user.id, name=claim_name, preferred_username=username, is_admin=False)
    provisioner = auth_setup.BladeAgentProvisioner(user_db)
    headers = {}
    if source == "pat":
        original_app = app
        async def app(scope, receive, send):
            refreshed = await provisioner.provision_user(claims)
            scope.setdefault("state", {}).update(api_key_user=refreshed, api_key_claims={"name": claim_name, "is_admin": False})
            await original_app(scope, receive, send)
    else:
        async def verify(token):
            return await provisioner.provision_user(claims), claims
        async def ensure_pat(*args, **kwargs):
            pass
        monkeypatch.setattr(auth_setup, "verify_and_provision", verify)
        monkeypatch.setattr(app_module, "ensure_user_pat_async", ensure_pat)
        headers = {"Cookie": f"{auth_harness.config.cookie.name}=test-jwt"}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/auth/me", headers=headers)
        miniapp = await client.get("/api/auth/me?miniapp=1", headers=headers)
    assert miniapp.status_code == 200
    assert miniapp.json() == {"display_name": expected, "avatar_url": user.avatar_url}
    assert response.status_code == 200
    assert response.json()["display_name"] == expected
    assert response.json()["username"] == username
    user = user_db.get_by_id(user.id)
    assert user.display_name == ((claim_name or "").strip() or stored_name)


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [500, 502, 503, 504])
async def test_refresh_preserves_cookies_on_bo_failure(status):
    from blade_auth_client import BladeAuth
    from fastapi import FastAPI

    config = AuthConfig(oauth={"client_id": "ba", "client_secret": "test", "internal_endpoint": "http://oauth"})
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _: httpx.Response(status, text="temporarily unavailable")),
        event_hooks={"response": [auth_setup._preserve_auth_upstream_error]},
    ) as upstream:
        auth = BladeAuth(config, provisioner=SimpleNamespace(), http_client=upstream)
        app = FastAPI()
        app.include_router(auth.router, prefix="/api/auth")
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://ba") as browser:
            browser.cookies.set(config.cookie.refresh_name, "refresh")
            response = await browser.post("/api/auth/refresh")
    assert response.status_code == status
    assert "set-cookie" not in response.headers


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/api/auth/me", "/api/auth/refresh"])
async def test_late_passive_rejection_preserves_next_login_cookies(tmp_path, auth_harness, monkeypatch, path):
    import asyncio
    from blade_agent.server import app as app_module
    from starlette.responses import Response

    backend = app_module.create_app(workspace=tmp_path / "workspace")
    name = auth_harness.config.cookie.name
    refresh = auth_harness.config.cookie.refresh_name
    entered, resume = asyncio.Event(), asyncio.Event()

    async def app(scope, receive, send):
        if scope["path"] == "/test-login-b":
            response = Response()
            response.set_cookie(name, "B")
            response.set_cookie(refresh, "refresh-B")
            return await response(scope, receive, send)

        async def delay_a(message):
            if message["type"] == "http.response.start":
                entered.set()
                await resume.wait()
            await send(message)

        await backend(scope, receive, delay_a)

    async def reject_a(token):
        raise InvalidTokenError("old login")

    monkeypatch.setattr(auth_setup, "verify_and_provision", reject_a)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://ba.test") as client:
        client.cookies.set(name, "A", domain="ba.test", path="/")
        pending = asyncio.create_task(client.request("GET" if path.endswith("/me") else "POST", path,
                                                     headers={"X-Blade-Browser-Session": "passive"}))
        try:
            await asyncio.wait_for(entered.wait(), 10)
            await client.get("/test-login-b")
        finally:
            resume.set()
        response = await pending
        assert response.status_code == 401
        assert client.cookies.get(name) == "B"
        assert client.cookies.get(refresh) == "refresh-B"


@pytest.mark.asyncio
@pytest.mark.parametrize("error,expected_status", [("invalid_client", 502), ("invalid_grant", 401)])
async def test_refresh_distinguishes_client_configuration_from_user_grant(error, expected_status):
    from blade_auth_client import BladeAuth
    from fastapi import FastAPI

    config = AuthConfig(oauth={"client_id": "ba", "client_secret": "test", "internal_endpoint": "http://oauth"})
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _: httpx.Response(401, json={"error": error})),
        event_hooks={"response": [auth_setup._preserve_auth_upstream_error]},
    ) as upstream:
        app = FastAPI()
        app.include_router(BladeAuth(config, provisioner=SimpleNamespace(), http_client=upstream).router, prefix="/api/auth")
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://ba") as browser:
            browser.cookies.set(config.cookie.refresh_name, "refresh")
            response = await browser.post("/api/auth/refresh")
    assert response.status_code == expected_status
    assert ("set-cookie" in response.headers) == (error == "invalid_grant")


@pytest.mark.asyncio
async def test_refresh_retries_with_same_cookie_after_quota_is_released():
    from unittest.mock import AsyncMock
    from urllib.parse import parse_qs
    from blade_auth_client import BladeAuth
    from fastapi import FastAPI

    config = AuthConfig(oauth={"client_id": "ba", "client_secret": "test", "internal_endpoint": "http://oauth"})
    quota_full = True

    class Provisioner:
        async def provision_user(self, claims):
            assert claims.sub == "alice"
            return SimpleNamespace(id=claims.sub)

    def exchange(request):
        assert parse_qs(request.content.decode())["refresh_token"] == ["original"]
        if quota_full:
            return httpx.Response(403, json={"error": "access_denied"})
        return httpx.Response(200, json={"access_token": "renewed", "refresh_token": "next"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(exchange),
                                 event_hooks={"response": [auth_setup._preserve_auth_upstream_error]}) as upstream:
        auth = BladeAuth(config, provisioner=Provisioner(), http_client=upstream)
        auth._verifier.verify = AsyncMock(return_value={"sub": "alice"})
        app = FastAPI()
        app.include_router(auth.router, prefix="/api/auth")
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://ba.test") as page:
            page.cookies.set(config.cookie.refresh_name, "original", domain="ba.test", path="/")
            denied = await page.post("/api/auth/refresh")
            assert denied.status_code == 429
            assert "set-cookie" not in denied.headers
            quota_full = False
            assert (await page.post("/api/auth/refresh")).status_code == 200
            assert page.cookies.get(config.cookie.name) == "renewed"
            assert page.cookies.get(config.cookie.refresh_name) == "next"
