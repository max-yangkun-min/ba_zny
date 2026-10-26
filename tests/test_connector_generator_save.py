"""Exercise the generator's filesystem save and discovery handoff, not login."""
import pytest
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "builtin/skills/generate-connector/scripts/save-connector.py"


def test_save_and_update_confirm_discovery_without_connecting(tmp_path):
    calls = []
    class Catalog(BaseHTTPRequestHandler):
        def do_POST(self):
            calls.append((self.path, self.headers.get("Authorization")))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"valid":true}')
        def do_GET(self):
            calls.append((self.path, self.headers.get("Authorization")))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps({"connectors": [{"name": "connector.personal.erpnext", "connection": {"status": "disconnected"}}]}).encode())
        def log_message(self, *args):
            pass
    server = ThreadingHTTPServer(("127.0.0.1", 0), Catalog)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        source = tmp_path / "package"
        shutil.copytree(ROOT / "tests/fixtures/connectors/erpnext", source)
        env = {**os.environ, "HOME": str(tmp_path / "home"), "BLADE_API_URL": f"http://127.0.0.1:{server.server_port}", "BLADE_API_TOKEN": "test-only-identity"}
        for _ in range(2):
            result = subprocess.run([sys.executable, str(SCRIPT), str(source)], env=env, text=True, capture_output=True, timeout=15)
            assert result.returncode == 0, result.stderr
            saved = json.loads(result.stdout.splitlines()[-1])
            assert saved["saved"] and saved["discovered"]
            assert saved["connection_status"] == "disconnected"
            assert "test-only-identity" not in result.stdout + result.stderr
        assert Path(saved["backup"]).joinpath("plugin.json").is_file()
        assert calls == [("/api/connectors:validate-package", "Bearer test-only-identity"), ("/api/connectors", "Bearer test-only-identity")] * 2
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_save_rejects_links_before_replacing_existing_package(tmp_path):
    source = tmp_path / "package"
    shutil.copytree(ROOT / "tests/fixtures/connectors/erpnext", source)
    (source / "linked-secret").symlink_to("plugin.json")
    home = tmp_path / "home"
    target = home / ".blade/connectors/erpnext"
    target.mkdir(parents=True)
    (target / "keep").write_text("original")
    result = subprocess.run([sys.executable, str(SCRIPT), str(source)], env={**os.environ, "HOME": str(home)}, text=True, capture_output=True, timeout=15)
    assert result.returncode != 0
    assert (target / "keep").read_text() == "original"


@pytest.mark.parametrize("invalid", ["missing_operations", "null_operations", "global_scope", "http_server", "duplicate_reference"])
def test_invalid_runtime_contract_never_replaces_working_package(tmp_path, invalid):
    source = tmp_path / "package"
    shutil.copytree(ROOT / "tests/fixtures/connectors/erpnext", source)
    manifest = json.loads((source / "plugin.json").read_text())
    extension = manifest["extensions"]["cn.com.bladeai.agent"]
    if invalid == "missing_operations":
        del extension["connector"]["operations"]
    elif invalid == "null_operations":
        extension["connector"]["operations"] = None
    elif invalid == "global_scope":
        extension["config"]["fields"]["base_url"]["scope"] = "global"
    elif invalid == "http_server":
        mcp = json.loads((source / "mcp.json").read_text())
        mcp["mcpServers"]["erp"]["type"] = "streamable-http"
        (source / "mcp.json").write_text(json.dumps(mcp))
    else:
        extension["connector"]["operations"].append(extension["connector"]["lifecycle"]["connect"])
    (source / "plugin.json").write_text(json.dumps(manifest))
    home = tmp_path / "home"
    target = home / ".blade/connectors/erpnext"
    target.mkdir(parents=True)
    (target / "keep").write_text("working-package")
    result = subprocess.run([sys.executable, str(SCRIPT), str(source)], env={**os.environ, "HOME": str(home)}, text=True, capture_output=True, timeout=15)
    assert result.returncode != 0
    assert (target / "keep").read_text() == "working-package"


def test_runtime_validation_rejection_preserves_existing_package(tmp_path):
    calls = []
    class Reject(BaseHTTPRequestHandler):
        def do_POST(self):
            calls.append(self.path)
            self.send_response(422)
            self.end_headers()
            self.wfile.write(b'{"detail":"invalid runtime package"}')
        def log_message(self, *args):
            pass
    server = ThreadingHTTPServer(("127.0.0.1", 0), Reject)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        source = tmp_path / "package"
        shutil.copytree(ROOT / "tests/fixtures/connectors/erpnext", source)
        home = tmp_path / "home"
        target = home / ".blade/connectors/erpnext"
        target.mkdir(parents=True)
        (target / "keep").write_text("working-package")
        env = {**os.environ, "HOME": str(home), "BLADE_API_URL": f"http://127.0.0.1:{server.server_port}", "BLADE_API_TOKEN": "test-only-identity"}
        result = subprocess.run([sys.executable, str(SCRIPT), str(source)], env=env, text=True, capture_output=True, timeout=15)
        assert result.returncode != 0
        assert (target / "keep").read_text() == "working-package"
        assert calls == ["/api/connectors:validate-package"]
        assert list(target.parent.glob(".save-*")) == []
        assert "test-only-identity" not in result.stdout + result.stderr
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


@pytest.mark.parametrize("field", ["session_cookie", "authCookie", "cookie_header", "sessioncookie", "authcookie", "cookiejar"])
def test_generated_cookie_inputs_are_rejected(tmp_path, field):
    source = tmp_path / "package"
    shutil.copytree(ROOT / "tests/fixtures/connectors/erpnext", source)
    manifest = json.loads((source / "plugin.json").read_text())
    config = manifest["extensions"]["cn.com.bladeai.agent"]["config"]
    config["fields"][field] = {"scope": "personal", "secret": True}
    schema = json.loads((source / "config.schema.json").read_text())
    schema["properties"][field] = {"type": "string", "title": "会话信息", "writeOnly": True}
    (source / "config.schema.json").write_text(json.dumps(schema))
    (source / "plugin.json").write_text(json.dumps(manifest))
    result = subprocess.run([sys.executable, str(SCRIPT.with_name("check-package.py")), str(source)], text=True, capture_output=True, timeout=15)
    assert result.returncode != 0
    assert "do not ask users to enter Cookie" in result.stdout
