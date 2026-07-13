from __future__ import annotations

from pathlib import Path

import pytest
from starlette.requests import Request

from blade_agent.server.session_route_proxy import SessionRouteProxy
from blade_agent.server.session_service_routes import (
    SessionServiceRouteStore,
    current_service_url_from_env,
    extract_session_id_from_path,
)


def test_extract_session_id_from_path() -> None:
    assert extract_session_id_from_path("/api/sessions/abc123") == "abc123"
    assert extract_session_id_from_path("/api/sessions/abc123/files/a.txt") == "abc123"
    assert extract_session_id_from_path("/api/session-assets/abc123") is None


def test_current_service_url_from_explicit_env(monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "ba-1:8020/")

    assert current_service_url_from_env() == "http://ba-1:8020"


def test_current_service_url_returns_none_when_unset(monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.delenv("BLADE_AGENT_SERVICE_URL", raising=False)

    assert current_service_url_from_env() is None


@pytest.mark.asyncio
async def test_session_route_proxy_is_disabled_when_service_url_unset(
    monkeypatch,
    tmp_path: Path,
) -> None:  # noqa: ANN001
    monkeypatch.delenv("BLADE_AGENT_SERVICE_URL", raising=False)
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")
    store.bind("session-1", "http://ba-2:8020")
    proxy = SessionRouteProxy(store)

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/sessions/session-1/files/PHASE.json",
        "query_string": b"",
        "headers": [],
        "server": ("testserver", 80),
        "scheme": "http",
        "client": ("127.0.0.1", 1234),
    }
    request = Request(scope, receive=lambda: {"type": "http.request", "body": b""})
    called = False

    async def call_next(_request: Request):  # noqa: ANN001
        nonlocal called
        called = True
        return object()

    response = await proxy.dispatch(request, call_next)
    await proxy.close()

    assert proxy.enabled is False
    assert called is True
    assert response is not None


def test_session_service_route_store_upserts(tmp_path: Path) -> None:
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")

    store.bind("session-1", "http://ba-1:8020")
    store.bind("session-1", "ba-2:8020")

    target = store.target_for_session("session-1")
    assert target is not None
    assert target.session_id == "session-1"
    assert target.service_url == "http://ba-2:8020"
    assert store.target_for_session("missing") is None


@pytest.mark.asyncio
async def test_session_route_proxy_handles_client_disconnect(monkeypatch, tmp_path: Path) -> None:  # noqa: ANN001
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://ba-1:8020")
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")
    store.bind("session-1", "http://ba-2:8020")
    proxy = SessionRouteProxy(store)

    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/sessions/session-1/messages",
        "query_string": b"",
        "headers": [],
        "server": ("testserver", 80),
        "scheme": "http",
        "client": ("127.0.0.1", 1234),
    }
    async def receive_disconnect() -> dict[str, str]:
        return {"type": "http.disconnect"}

    request = Request(scope, receive=receive_disconnect)

    async def unused_call_next(_request: Request):  # noqa: ANN001
        raise AssertionError("request should be routed to owner")

    response = await proxy.dispatch(request, unused_call_next)
    await proxy.close()

    assert response.status_code == 499
    assert isinstance(response, object)
