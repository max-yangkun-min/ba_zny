from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.requests import Request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cluster_mode"))

import blade_agent_gateway.auth as gateway_auth_module
from blade_agent_gateway.auth import TokenAuthenticator
from blade_agent_gateway.models import AuthenticatedIdentity


def _request(path: str, *, authorization: str | None = None, cookie: str | None = None) -> Request:
    headers: list[tuple[bytes, bytes]] = []
    if authorization is not None:
        headers.append((b"authorization", authorization.encode("latin-1")))
    if cookie is not None:
        headers.append((b"cookie", cookie.encode("latin-1")))
    return Request(
        {
            "type": "http",
            "method": "GET",
            "path": path.split("?", 1)[0],
            "query_string": path.split("?", 1)[1].encode("utf-8") if "?" in path else b"",
            "headers": headers,
        }
    )


def _authenticator() -> TokenAuthenticator:
    auth = TokenAuthenticator.__new__(TokenAuthenticator)
    auth._auth = type(
        "Auth",
        (),
        {"config": type("Config", (), {"cookie": type("Cookie", (), {"name": "blade_token"})()})()},
    )()
    return auth


def test_gateway_uses_internal_oauth_service_endpoint(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    auth_config = SimpleNamespace(
        oauth=SimpleNamespace(mock=False, internal_endpoint="http://yaml-oauth:19000")
    )

    monkeypatch.setattr(
        gateway_auth_module.AuthConfig,
        "from_yaml",
        lambda _path: auth_config,
    )
    monkeypatch.setattr(
        gateway_auth_module,
        "service_url",
        lambda name: "http://bo:8080" if name == "oauth" else None,
    )
    monkeypatch.setattr(
        gateway_auth_module,
        "BladeAuth",
        lambda config, **_kwargs: SimpleNamespace(config=config),
    )

    settings = SimpleNamespace(
        oauth_config_yaml_path=tmp_path / "oauth.yaml",
        auth_fresh_ttl_seconds=60,
        auth_stale_ttl_seconds=180,
        auth_cache_max_entries=128,
    )
    authenticator = TokenAuthenticator(settings)

    assert authenticator._auth.config.oauth.internal_endpoint == "http://bo:8080"


@pytest.mark.asyncio
async def test_gateway_request_auth_accepts_query_token(monkeypatch) -> None:
    auth = _authenticator()
    seen_tokens: list[str] = []

    async def verify_cached(token: str) -> AuthenticatedIdentity:
        seen_tokens.append(token)
        return AuthenticatedIdentity(user_id="user-1", token=token, claims={})

    monkeypatch.setattr(auth, "verify_cached", verify_cached)

    identity = await auth.from_request(_request("/api/sessions/x/files/a.txt?token=query-token"))

    assert identity.user_id == "user-1"
    assert seen_tokens == ["query-token"]


@pytest.mark.asyncio
async def test_gateway_request_auth_prefers_bearer_over_query_token(monkeypatch) -> None:
    auth = _authenticator()
    seen_tokens: list[str] = []

    async def verify_cached(token: str) -> AuthenticatedIdentity:
        seen_tokens.append(token)
        return AuthenticatedIdentity(user_id="user-1", token=token, claims={})

    monkeypatch.setattr(auth, "verify_cached", verify_cached)

    await auth.from_request(
        _request("/api/sessions/x/files/a.txt?token=query-token", authorization="Bearer header-token")
    )

    assert seen_tokens == ["header-token"]
