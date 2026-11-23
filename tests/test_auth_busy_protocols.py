"""Typed refresh overload survives HTTP boundaries."""

import pytest
from fastapi.testclient import TestClient

from blade_agent.server import api_key_middleware
from blade_agent.server.app import create_app
from blade_agent.server.auth_setup import AuthRefreshBusy
from blade_auth_client.errors import InvalidTokenError


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


@pytest.fixture
def protocol_app(tmp_path):
    (tmp_path / "workspace").mkdir()
    (tmp_path / "skills").mkdir()
    return create_app(workspace=tmp_path / "workspace")


@pytest.mark.parametrize("entry", ["media", "extension"])
@pytest.mark.parametrize("busy", [True, False], ids=["busy", "invalid"])
def test_resolver_http_keeps_overload_distinct_from_invalid_credentials(
    protocol_app, monkeypatch, entry, busy
):
    calls = 0

    async def verify(token):
        nonlocal calls
        calls += 1
        if busy:
            raise AuthRefreshBusy()
        raise InvalidTokenError("invalid fixture token")

    monkeypatch.setattr(api_key_middleware, "verify_and_provision", verify)
    headers = {"Origin": "https://client.example"}
    with TestClient(protocol_app) as client:
        if entry == "media":
            response = client.get(
                "/api/app-dev/templates/team/demo/media/image.png?token=sk-blade-v3-fixture",
                headers=headers,
            )
        else:
            response = client.post(
                "/api/auth/extension/session-token",
                headers={**headers, "Authorization": "Bearer sk-blade-v3-fixture"},
            )
    assert calls == 1
    assert response.status_code == (429 if busy else 401)
    if busy:
        assert response.headers["retry-after"] == "1"
        assert response.headers["access-control-allow-origin"] == headers["Origin"]
        assert (
            "retry-after" in response.headers["access-control-expose-headers"].lower()
        )
        assert "set-cookie" not in response.headers
