"""Real attempted external requests stop at the audit boundary, before DNS."""
import socket

import httpx
import pytest

from tests._helpers.network_guard import take_violations


@pytest.fixture(autouse=True)
def require_offline_guard(request):
    if not request.config.getoption("block_external_network", default=False):
        pytest.skip("requires --block-external-network")


@pytest.mark.parametrize("attempt", [
    lambda: socket.getaddrinfo("gateway.invalid", 443),
    lambda: socket.create_connection(("192.0.2.1", 443)),
    lambda: httpx.get("https://gateway.invalid/v1/models", trust_env=False),
])
def test_external_dns_tcp_and_https_are_blocked_before_send(attempt):
    with pytest.raises(AssertionError, match="External network blocked"):
        attempt()
    assert take_violations()


def test_local_tcp_fixture_is_allowed():
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        with socket.create_connection(server.getsockname()) as client:
            with server.accept()[0] as peer:
                client.sendall(b"local-test")
                assert peer.recv(10) == b"local-test"
    assert not take_violations()


def test_undeclared_metadata_probe_uses_no_socket_transport(monkeypatch):
    from blade_agent.host.llm import config
    def forbidden(*_args, **_kwargs):
        raise AssertionError("metadata guard reached socket or DNS")
    monkeypatch.setattr(socket, "getaddrinfo", forbidden)
    monkeypatch.setattr(socket.socket, "connect", forbidden)
    with pytest.raises(AssertionError, match="Undeclared external model metadata"):
        config.httpx.get("https://gateway.invalid/v1/models")
    assert take_violations() == ["Undeclared external model metadata request: GET gateway.invalid/v1/models"]


def test_metadata_guard_preserves_real_loopback_wire():
    import json
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from blade_agent.host.llm import config
    paths = []
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            paths.append(self.path)
            body = json.dumps({"data": [{"id": "local-wire"}]}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def log_message(self, *_args):
            pass
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        response = config.httpx.get(f"http://127.0.0.1:{server.server_port}/models", trust_env=False)
        assert response.json() == {"data": [{"id": "local-wire"}]}
        assert paths == ["/models"]
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
    assert not take_violations()


@pytest.mark.parametrize("host", ["skills.example", "localhost.attacker.invalid", "127.0.0.1.attacker.invalid"])
def test_external_sync_http_never_calls_underlying_pool(host, monkeypatch):
    from unittest.mock import Mock
    transport = httpx.HTTPTransport()
    called = Mock(side_effect=AssertionError("underlying network pool reached"))
    monkeypatch.setattr(transport._pool, "handle_request", called)
    with httpx.Client(transport=transport, trust_env=False) as client:
        with pytest.raises(AssertionError, match="blocked before HTTP transport"):
            client.get(f"https://{host}/skills")
    called.assert_not_called()
    assert take_violations()


@pytest.mark.asyncio
async def test_external_async_http_never_calls_underlying_pool(monkeypatch):
    from unittest.mock import AsyncMock
    transport = httpx.AsyncHTTPTransport()
    called = AsyncMock(side_effect=AssertionError("underlying network pool reached"))
    monkeypatch.setattr(transport._pool, "handle_async_request", called)
    async with httpx.AsyncClient(transport=transport, trust_env=False) as client:
        with pytest.raises(AssertionError, match="blocked before HTTP transport"):
            await client.post("https://skills.example/skills", json={"fixture": "only"})
    called.assert_not_called()
    assert take_violations()


@pytest.mark.asyncio
async def test_declared_mock_transport_is_not_intercepted():
    def respond(request):
        return httpx.Response(200, json={"fixture": request.url.host})
    transport = httpx.MockTransport(respond)
    with httpx.Client(transport=transport) as client:
        assert client.get("https://skills.example/skills").json() == {"fixture":"skills.example"}
    async with httpx.AsyncClient(transport=transport) as client:
        assert (await client.get("https://skills.example/skills")).json() == {"fixture":"skills.example"}
    assert not take_violations()
