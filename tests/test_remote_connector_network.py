"""Runtime DNS policy is checked before connecting, with no second lookup."""
import json
from pathlib import Path
import socket
from types import SimpleNamespace
import ssl
import pytest

ASSET = Path(__file__).resolve().parents[1] / "ba/internal/server/assets/remote_connector.py"

@pytest.fixture
def adapter(tmp_path):
    (tmp_path / "remote.json").write_text(json.dumps({"url": "https://mcp.example/mcp"}))
    (tmp_path / "tools.json").write_text("[]")
    scope = {"__file__": str(tmp_path / "server.py"), "__name__": "remote_test"}
    exec(compile(ASSET.read_text(), str(ASSET), "exec"), scope)
    return scope

class Socket:
    def __init__(self, connections):
        self.connections = connections
    def settimeout(self, timeout):
        pass
    def setsockopt(self, *args):
        pass
    def connect(self, endpoint):
        self.connections.append(endpoint)
    def close(self):
        pass


def resolved(ip):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443))]


def test_rebinding_is_rejected_before_private_connection(adapter, monkeypatch):
    connections, lookups = [], []
    def dns(*args):
        lookups.append(args[0])
        return resolved("8.8.8.8" if len(lookups) == 1 else "127.0.0.1")
    monkeypatch.setattr(socket, "getaddrinfo", dns)
    monkeypatch.setattr(socket, "socket", lambda *args: Socket(connections))
    adapter["pinned_socket"]({"allowed_addresses": []}, ("mcp.example", 443), 5)
    with pytest.raises(ValueError, match="NETWORK_POLICY_DENIED"):
        adapter["pinned_socket"]({"allowed_addresses": []}, ("mcp.example", 443), 5)
    assert connections == [("8.8.8.8", 443)]
    assert lookups == ["mcp.example", "mcp.example"]


def test_mixed_dns_and_revoked_private_policy_do_not_dial(adapter, monkeypatch):
    connections = []
    monkeypatch.setattr(socket, "socket", lambda *args: Socket(connections))
    monkeypatch.setattr(socket, "getaddrinfo", lambda *args: resolved("8.8.8.8") + resolved("127.0.0.1"))
    with pytest.raises(ValueError):
        adapter["pinned_socket"]({"allowed_addresses": []}, ("mcp.example", 443), 5)
    assert connections == []
    monkeypatch.setattr(socket, "getaddrinfo", lambda *args: resolved("127.0.0.1"))
    adapter["pinned_socket"]({"allowed_addresses": ["127.0.0.1"]}, ("mcp.example", 443), 5)
    with pytest.raises(ValueError):
        adapter["pinned_socket"]({"allowed_addresses": []}, ("mcp.example", 443), 5)
    assert connections == [("127.0.0.1", 443)]


def test_tls_keeps_host_validation_while_dialing_checked_ip(adapter, monkeypatch):
    connections, tls_names = [], []
    monkeypatch.setattr(socket, "getaddrinfo", lambda *args: resolved("8.8.8.8"))
    monkeypatch.setattr(socket, "socket", lambda *args: Socket(connections))
    conn = adapter["PinnedHTTPSConnection"]("mcp.example", timeout=5, network_policy={"allowed_addresses": []})
    assert conn._context.check_hostname
    assert conn._context.verify_mode == ssl.CERT_REQUIRED
    def wrap(sock, *, server_hostname):
        tls_names.append(server_hostname)
        return sock
    conn._context = SimpleNamespace(wrap_socket=wrap)
    conn.connect()
    assert connections == [("8.8.8.8", 443)]
    assert tls_names == ["mcp.example"]


@pytest.mark.parametrize("ending", [b"\n", b"\r\n", b"\r"])
@pytest.mark.parametrize("chunk_size", [1, 7, 65536])
def test_sse_media_type_accepts_case_parameters_and_line_endings(adapter, ending, chunk_size):
    import io

    class EventResponse:
        headers = {"Content-Type": "Text/Event-Stream; Charset=utf-8"}

        def __init__(self):
            self.stream = io.BytesIO(b'data: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}' + ending * 2)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def read1(self, limit):
            return self.stream.read1(min(limit, chunk_size))

        def read(self, *args):
            raise AssertionError("SSE was incorrectly treated as JSON")

    remote = adapter["Remote"]("", {})
    remote.opener = SimpleNamespace(open=lambda *args, **kwargs: EventResponse())
    assert remote.request("tools/list", {}) == {"tools": []}


def test_sse_input_bound_applies_to_unterminated_lines_and_multiple_events(adapter):
    import io

    for payload in (b"x" * 33, b": ping\r\r" * 5):
        with pytest.raises(ValueError, match="RESULT_TOO_LARGE"):
            list(adapter["sse_lines"](io.BytesIO(payload), limit=32))


def test_remote_cleanup_protocol_failure_preserves_completed_call(adapter, monkeypatch):
    import http.client

    def malformed_cleanup(*args, **kwargs):
        raise http.client.LineTooLong("test status line")

    remote = adapter["Remote"]("", {})
    remote.headers["Mcp-Session-Id"] = "session-test-only"
    remote.opener = SimpleNamespace(open=malformed_cleanup)
    remote.initialize = lambda: None
    result = {"content": [{"type": "text", "text": "completed"}]}
    remote.request = lambda *args, **kwargs: result
    monkeypatch.setitem(adapter, "Remote", lambda *args: remote)
    monkeypatch.setitem(adapter, "TOOLS", [{"name": "list_items"}])
    assert adapter["dispatch"]({"method": "tools/call", "params": {"name": "list_items"}}) == result
