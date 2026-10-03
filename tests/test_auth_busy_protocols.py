"""Typed refresh overload survives HTTP, accepted WebSocket and Socket.IO boundaries."""

from types import SimpleNamespace

import pytest
import socketio
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from blade_agent.server import api_key_middleware, deps, socketio_handlers
from blade_agent.server.app import create_app
from blade_agent.server.auth_setup import AuthRefreshBusy
from blade_auth_client import CasdoorClaims
from blade_auth_client.errors import InvalidTokenError


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


@pytest.fixture
def protocol_app(tmp_path):
    (tmp_path / "workspace").mkdir()
    (tmp_path / "skills").mkdir()
    return create_app(workspace=tmp_path / "workspace", skills_path=tmp_path / "skills")


@pytest.mark.parametrize("entry", ["media", "extension"])
@pytest.mark.parametrize("busy", [True, False], ids=["busy", "invalid"])
def test_resolver_http_keeps_overload_distinct_from_invalid_credentials(
    protocol_app, monkeypatch, entry, busy
):
    calls = 0
    user = deps.get_user_db().ensure_casdoor_user("protocol-user", "protocol-user")

    async def verify(token):
        nonlocal calls
        calls += 1
        # Preserve middleware priority: the extension's first verification succeeds,
        # then its route's resolver encounters a newly saturated refresh pool.
        if entry == "extension" and calls == 1:
            return user, CasdoorClaims(sub=user.id)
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
    assert calls == (2 if entry == "extension" else 1)
    assert response.status_code == (429 if busy else 401)
    if busy:
        assert response.headers["retry-after"] == "1"
        assert response.headers["access-control-allow-origin"] == headers["Origin"]
        assert (
            "retry-after" in response.headers["access-control-expose-headers"].lower()
        )
        assert "set-cookie" not in response.headers


@pytest.mark.parametrize("busy", [True, False], ids=["busy", "invalid"])
def test_accepted_browser_websocket_uses_temporary_close_without_http_response(
    protocol_app, monkeypatch, busy
):
    async def verify(token):
        if busy:
            raise AuthRefreshBusy()
        raise InvalidTokenError("invalid fixture token")

    monkeypatch.setattr(api_key_middleware, "verify_and_provision", verify)
    with TestClient(protocol_app) as client:
        with client.websocket_connect("/api/browser/ws") as ws:
            ws.send_json(
                {"type": "auth", "token": "sk-blade-v3-fixture", "client_id": "fixture"}
            )
            with pytest.raises(WebSocketDisconnect) as error:
                ws.receive_json()
    assert error.value.code == (1013 if busy else 1008)
    assert ("busy" if busy else "invalid api key") in error.value.reason


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "token", ["sk-blade-v3-fixture", "jwt-fixture"], ids=["pat", "jwt"]
)
async def test_socketio_reports_typed_temporary_auth_error(monkeypatch, token):
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    monkeypatch.setattr(
        socketio_handlers,
        "get_auth",
        lambda: SimpleNamespace(
            config=SimpleNamespace(cookie=SimpleNamespace(name="fixture-cookie")),
        ),
    )

    async def verify(token):
        raise AuthRefreshBusy()

    monkeypatch.setattr(socketio_handlers, "verify_and_provision", verify)
    with pytest.raises(socketio.exceptions.ConnectionRefusedError) as error:
        await sio.handlers["/"]["connect"]("fixture-sid", {}, {"token": token})
    assert error.value.error_args["data"] == {
        "code": "auth_busy",
        "status": 429,
        "retry_after": 1,
    }

    async def invalid(token):
        raise InvalidTokenError("invalid fixture token")

    monkeypatch.setattr(socketio_handlers, "verify_and_provision", invalid)
    assert (
        await sio.handlers["/"]["connect"]("fixture-sid", {}, {"token": token}) is False
    )
