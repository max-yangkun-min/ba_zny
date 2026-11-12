"""Real Unix HTTP transport; no Playwright/Chrome process or sandbox changes."""

from __future__ import annotations

import http.server
import importlib.machinery
import importlib.util
import json
import socketserver
import threading
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace

import pytest


@pytest.fixture
def unix_browserd(tmp_path, monkeypatch):
    script = Path(__file__).resolve().parents[1] / "builtin/clis/chrome-cli/chrome"
    loader = importlib.machinery.SourceFileLoader("chrome_transport_test", str(script))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    module.BROWSERD_SOCKET = str(tmp_path / "b.sock")
    token = tmp_path / "browser.token"
    module.BROWSERD_TOKEN_FILE = str(token)
    token.write_text("first-token\n")
    (tmp_path / "browser.policy").write_text('{"enabled":true,"source":"sandbox"}')
    module.SESSION_ID = "session a/b"
    requests = []
    heartbeat_seen = threading.Event()
    state = SimpleNamespace(_heartbeat_generation=1)

    class Handler(http.server.BaseHTTPRequestHandler):
        def handle_request(self):
            requests.append((self.command, self.path, dict(self.headers), self.rfile.read(int(self.headers.get("Content-Length", 0)))))
            if self.path.startswith("/cdp-clients/heartbeat"):
                # End this generation without a reconnect/sleep in the test.
                state._heartbeat_generation = 2
                heartbeat_seen.set()
            if self.path == "/redirect":
                self.send_response(302)
                self.send_header("Location", "http://127.0.0.1:1/leak")
                self.end_headers()
                return
            code = 403 if self.path == "/forbidden" else 200
            self.send_response(code)
            self.end_headers()
            self.wfile.write(json.dumps({"data": []}).encode())

        do_GET = handle_request
        do_POST = handle_request

        def log_message(self, *args):
            pass

    server = socketserver.UnixStreamServer(module.BROWSERD_SOCKET, Handler)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    # A configured Unix channel must not call urlopen or open a TCP connection,
    # even if proxy variables exist or a component fails.
    monkeypatch.setenv("http_proxy", "http://127.0.0.1:1")
    def reject_tcp(*args, **kwargs):
        pytest.fail("Unix browserd transport attempted TCP")
    monkeypatch.setattr(module.socket, "create_connection", reject_tcp)
    monkeypatch.setattr(urllib.request, "urlopen", reject_tcp)
    try:
        yield module, requests, token, state, heartbeat_seen
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_unix_browserd_requests_preserve_session_method_body_and_rotate_token(unix_browserd):
    module, requests, token, _, _ = unix_browserd
    assert module.browserd_tabs(scoped=True) == []
    assert requests[0][1] == "/tabs?session=session%20a%2Fb"
    assert requests[0][2]["X-Browserd-Token"] == "first-token"
    token.write_text("second-token")
    req = urllib.request.Request(f"{module.BROWSERD}/tabs/creation-lease", data=b'{"x":1}', method="POST")
    with module._browserd_open(req, timeout=2) as response:
        assert response.status == 200
    assert requests[1][0] == "POST"
    assert requests[1][3] == b'{"x":1}'
    assert requests[1][2]["X-Browserd-Token"] == "second-token"


def test_unix_browserd_heartbeat_uses_same_authenticated_socket(unix_browserd):
    module, requests, _, state, seen = unix_browserd
    thread = threading.Thread(target=module._cdp_heartbeat_loop, args=(state, 1, "unused", 9223, "/cdp-clients/heartbeat?session=s"))
    thread.start()
    thread.join(timeout=3)
    assert not thread.is_alive()
    assert seen.is_set()
    assert requests[0][2]["X-Browserd-Token"] == "first-token"


def test_warm_browser_keeps_unix_transport_and_cold_start_budget(unix_browserd, monkeypatch):
    module, requests, *_ = unix_browserd
    original_open = module._browserd_open
    budgets = []

    def open_browserd(request, *, timeout):
        budgets.append(timeout)
        return original_open(request, timeout=timeout)

    def cdp_ready(address, *, timeout):
        assert address == "http://127.0.0.1:9222/json/version"
        assert timeout == 1
        return SimpleNamespace(close=lambda: None)

    monkeypatch.setattr(module, "_browserd_open", open_browserd)
    monkeypatch.setattr(urllib.request, "urlopen", cdp_ready)
    assert module.warm_browser("http://127.0.0.1:9222") == (True, "")
    assert budgets == [30]
    assert len(requests) == 1
    assert requests[0][1] == "/health?ensure=1"
    assert requests[0][2]["X-Browserd-Token"] == "first-token"


@pytest.mark.parametrize("path,code", [("/forbidden", 403), ("/redirect", 302)])
def test_unix_browserd_keeps_http_errors_and_never_follows_redirects(unix_browserd, path, code):
    module, requests, *_ = unix_browserd
    with pytest.raises(urllib.error.HTTPError) as exc:
        module._browserd_open(f"{module.BROWSERD}{path}", timeout=2)
    assert exc.value.code == code
    exc.value.close()
    assert len(requests) == 1


@pytest.mark.parametrize("value", ["", "x\ny", "x\x00y", "x" * 257])
def test_unix_browserd_rejects_invalid_token_without_tcp_fallback(unix_browserd, value):
    module, requests, token, *_ = unix_browserd
    token.write_text(value)
    with pytest.raises(OSError):
        module._browserd_open(f"{module.BROWSERD}/health", timeout=1)
    assert not requests


def test_unix_browserd_rejects_foreign_origin_and_missing_socket(unix_browserd):
    module, requests, *_ = unix_browserd
    with pytest.raises(OSError):
        module._browserd_open("http://other.invalid/health", timeout=1)
    module.BROWSERD_SOCKET += ".missing"
    with pytest.raises(urllib.error.URLError):
        module._browserd_open(f"{module.BROWSERD}/health", timeout=1)
    assert not requests


def test_legacy_browserd_uses_existing_http_adapter(monkeypatch):
    script = Path(__file__).resolve().parents[1] / "builtin/clis/chrome-cli/chrome"
    loader = importlib.machinery.SourceFileLoader("chrome_legacy_transport_test", str(script))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    module.BROWSERD_SOCKET = ""
    sentinel = object()
    monkeypatch.setattr(urllib.request, "urlopen", lambda request, timeout: sentinel)
    assert module._browserd_open(f"{module.BROWSERD}/health", timeout=1) is sentinel


def test_platform_browser_reuse_rechecks_node_broker(unix_browserd):
    """An existing Playwright/CDP connection cannot preserve a revoked allow."""
    from datetime import datetime, timezone, timedelta
    module, _, _, _, _ = unix_browserd
    mode = [200]
    calls = []

    class Broker(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            calls.append((self.path, self.headers.get("X-Browserd-Token")))
            self.send_response(mode[0])
            self.end_headers()
            self.wfile.write(json.dumps({"expires_at": (datetime.now(timezone.utc) + timedelta(seconds=20)).isoformat()}).encode())
        def log_message(self, *args):
            pass

    address = str(Path(module.BROWSERD_SOCKET).with_name("browser-auth.sock"))
    server = socketserver.UnixStreamServer(address, Broker)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    session = module.Session()
    browser = SimpleNamespace(is_connected=lambda: True)
    session._pw = object()
    session._browser = browser
    session._browser_endpoint = module.CDP_DEFAULT
    try:
        module.require_platform_browser(prepare=False)
        mode[0] = 403
        with pytest.raises(module.ChromeError, match="未开通"):
            module.fresh_screenshot({}, ["/tmp/unused.png"], 5000)
        mode[0] = 200
        assert session.browser_for(module.CDP_DEFAULT) is browser
        mode[0] = 403
        with pytest.raises(module.ChromeError, match="未开通"):
            session.browser_for(module.CDP_DEFAULT)
        mode[0] = 503
        with pytest.raises(module.ChromeError, match="暂时无法确认"):
            session.browser_for(module.CDP_DEFAULT)
        mode[0] = 200
        assert session.browser_for(module.CDP_DEFAULT) is browser
        assert calls == [("/authorize", "first-token")] * 2 + [("/prepare", "first-token")] * 4
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
