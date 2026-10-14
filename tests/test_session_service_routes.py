"""Retained capability routing never reads a session creator's old URL."""
from types import SimpleNamespace
import threading

import pytest
import httpx
from starlette.requests import Request, ClientDisconnect

from blade_agent.server import deps, socketio_handlers
from blade_agent.server.session_route_proxy import SessionRouteProxy
from blade_agent.server.session_service_routes import extract_session_id_from_path


def _request(path="/api/sessions/session01/stop", receive=None):
    scope = {"type":"http", "method":"POST", "path":path, "query_string":b"view=raw", "headers":[(b"authorization",b"Bearer owner")],"server":("test",80),"scheme":"http"}
    return Request(scope, receive=receive)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind,replay,forwarded", [("sandbox", {}, False), ("daemon", {}, False), ("native", {}, True), ("sandbox", {"status":"replay"}, True)])
async def test_http_and_socket_choose_the_same_retained_capability(monkeypatch, kind, replay, forwarded):
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18019")
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)
    event_thread = threading.get_ident()
    def binding(_):
        assert threading.get_ident() != event_thread
        return SimpleNamespace(runtime_type=kind)
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get_including_closed=binding))
    monkeypatch.setattr(deps, "get_engine", lambda: SimpleNamespace(get_session=lambda _: SimpleNamespace(replay_state=replay)))
    proxy = SessionRouteProxy()
    calls = []
    async def forward(request, url, session_id):
        calls.append((url, session_id))
        return "forwarded"
    async def local(_):
        return "local"
    monkeypatch.setattr(proxy, "_proxy", forward)
    try:
        result = await proxy.dispatch(_request(), local)
        is_local, url = await socketio_handlers._is_session_owned_by_current_service("session01")
    finally:
        await proxy.close()
    assert result == ("forwarded" if forwarded else "local")
    assert is_local is not forwarded
    assert url == ("http://127.0.0.1:18019" if forwarded else None)
    assert calls == ([("http://127.0.0.1:18019", "session01")] if forwarded else [])


@pytest.mark.asyncio
async def test_connection_worker_never_routes_back_to_an_http_worker(monkeypatch):
    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "1")
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18019")
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: pytest.fail("connection worker must stay local"))
    proxy = SessionRouteProxy()
    try:
        assert await proxy.proxy_if_remote(_request(), "session01") is None
        assert await socketio_handlers._is_session_owned_by_current_service("session01") == (True, None)
    finally:
        await proxy.close()


@pytest.mark.asyncio
async def test_retained_http_proxy_keeps_streaming_and_client_disconnect(monkeypatch):
    proxy = SessionRouteProxy()
    await proxy._client.aclose()
    observed = []
    async def upstream(request):
        observed.append((request.url.path, request.url.query, request.headers["authorization"], await request.aread()))
        class Answer(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield b"answer"
        return httpx.Response(200, stream=Answer())
    proxy._client = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
    chunks = iter([{"type":"http.request","body":b"first","more_body":True},{"type":"http.request","body":b"last","more_body":False}])
    async def receive():
        return next(chunks)
    response = await proxy._proxy(_request(receive=receive), "http://127.0.0.1:18019", "session01")
    assert b"".join([part async for part in response.body_iterator]) == b"answer"
    await response.background()
    assert observed == [("/api/sessions/session01/stop", b"view=raw", "Bearer owner", b"firstlast")]
    async def disconnected():
        raise ClientDisconnect
    try:
        result = await proxy._proxy(_request(receive=disconnected), "http://127.0.0.1:18019", "session01")
        assert result.status_code == 499
    finally:
        await proxy.close()


def test_session_paths_exclude_other_resource_ids():
    assert extract_session_id_from_path("/api/sessions/session01/files/a") == "session01"
    assert extract_session_id_from_path("/api/browser-extension/sessions/session01/stop") == "session01"
    assert extract_session_id_from_path("/api/agent-board/projects/123") is None
