from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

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
    assert extract_session_id_from_path("/api/browser-extension/sessions/abc123/send") == "abc123"
    assert extract_session_id_from_path("/api/browser-extension/sessions/abc123/stop") == "abc123"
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


@pytest.mark.asyncio
async def test_session_route_proxy_can_route_project_scoped_session_action(
    monkeypatch,
    tmp_path: Path,
) -> None:  # noqa: ANN001
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://ba-1:8020")
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")
    store.bind("task-session", "http://ba-2:8020")
    proxy = SessionRouteProxy(store)
    proxied_requests: list[tuple[str, str]] = []

    async def fake_proxy(
        request: Request, service_url: str, session_id: str
    ) -> object:
        proxied_requests.append((service_url, session_id))
        return object()

    monkeypatch.setattr(proxy, "_proxy", fake_proxy)
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/agent-board/projects/7/board-tasks/4/stop",
        "query_string": b"",
        "headers": [],
        "server": ("testserver", 80),
        "scheme": "http",
        "client": ("127.0.0.1", 1234),
    }
    request = Request(scope, receive=lambda: {"type": "http.request", "body": b""})

    response = await proxy.proxy_if_remote(request, "task-session")
    await proxy.close()

    assert response is not None
    assert proxied_requests == [("http://ba-2:8020", "task-session")]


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

    class FakeClient:
        def build_request(self, method: str, target_url: str, **kwargs: Any) -> Any:
            return SimpleNamespace(method=method, target_url=target_url, **kwargs)

        async def send(self, req: Any, *, stream: bool) -> Any:
            assert stream is True
            async for _chunk in req.content:
                pass
            raise AssertionError("request stream should raise ClientDisconnect")

        async def aclose(self) -> None:
            return None

    proxy._client = FakeClient()  # type: ignore[assignment]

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


@pytest.mark.asyncio
async def test_session_route_proxy_streams_request_body(
    monkeypatch,
    tmp_path: Path,
) -> None:  # noqa: ANN001
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://ba-1:8020")
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")
    store.bind("session-1", "http://ba-2:8020")
    proxy = SessionRouteProxy(store)
    chunks = [b"chunk-1", b"chunk-2"]
    sent_chunks: list[bytes] = []

    class FakeResponse:
        status_code = 200
        headers: dict[str, str] = {}

        async def aiter_raw(self):  # noqa: ANN202
            yield b"ok"

        async def aclose(self) -> None:
            return None

    class FakeClient:
        def build_request(self, method: str, target_url: str, **kwargs: Any) -> Any:
            return SimpleNamespace(method=method, target_url=target_url, **kwargs)

        async def send(self, req: Any, *, stream: bool) -> FakeResponse:
            assert stream is True
            assert hasattr(req.content, "__aiter__")
            async for chunk in req.content:
                sent_chunks.append(chunk)
            return FakeResponse()

        async def aclose(self) -> None:
            return None

    proxy._client = FakeClient()  # type: ignore[assignment]

    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/sessions/session-1/upload",
        "query_string": b"",
        "headers": [(b"content-type", b"multipart/form-data; boundary=x")],
        "server": ("testserver", 80),
        "scheme": "http",
        "client": ("127.0.0.1", 1234),
    }
    receive_calls = 0

    async def receive() -> dict[str, object]:
        nonlocal receive_calls
        receive_calls += 1
        if receive_calls == 1:
            return {"type": "http.request", "body": chunks[0], "more_body": True}
        if receive_calls == 2:
            return {"type": "http.request", "body": chunks[1], "more_body": False}
        raise AssertionError("request body should only be consumed once")

    request = Request(scope, receive=receive)

    async def unused_call_next(_request: Request):  # noqa: ANN001
        raise AssertionError("request should be routed to owner")

    response = await proxy.dispatch(request, unused_call_next)
    await proxy.close()

    assert response.status_code == 200
    assert [chunk for chunk in sent_chunks if chunk] == chunks
