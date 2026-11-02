from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from mcp import Client
from mcp.client.stdio import StdioServerParameters


class _BladeAPIHandler(BaseHTTPRequestHandler):
    calls: list[tuple[str, dict[str, Any], str]] = []

    def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        length = int(self.headers.get("Content-Length", "0"))
        payload = json.loads(self.rfile.read(length).decode("utf-8"))
        self.calls.append(
            (self.path, payload, self.headers.get("Authorization", ""))
        )
        if self.path.endswith("/skills:mcp-tools"):
            body = {
                "skill_id": "org/demo",
                "tools": [
                    {
                        "name": "lookup",
                        "description": "查询城市",
                        "input_schema": {
                            "type": "object",
                            "properties": {"city": {"type": "string"}},
                            "required": ["city"],
                        },
                    }
                ],
            }
        elif self.path.endswith("/skills:run-tool"):
            body = {"result": {"city": payload["args"]["city"], "ok": True}}
        else:
            self.send_error(404)
            return
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, _format: str, *_args: Any) -> None:
        return


@pytest.fixture(scope="module")
def legacy_adapter_cli(tmp_path_factory):
    from blade_agent.host.sandbox.component_assets import resolve_go_binary

    source_root = Path(os.environ.get("BLADE_TEST_SOURCE_ROOT", Path(__file__).parents[1]))
    go = resolve_go_binary()
    assert go is not None, "Go toolchain is required for the real legacy MCP adapter"
    binary = tmp_path_factory.mktemp("legacy-mcp-cli") / "blade"
    built = subprocess.run(
        [str(go), "build", "-p", "2", "-mod=readonly", "-buildvcs=false", "-o", str(binary), "."],
        cwd=source_root / "builtin/clis/blade-cli", capture_output=True, text=True, timeout=120,
        env={**os.environ, "GOMAXPROCS": "2", "GOPROXY": "off", "GOTOOLCHAIN": "local"},
    )
    assert built.returncode == 0, built.stderr
    return binary


@pytest.mark.process
@pytest.mark.asyncio
async def test_adapter_exposes_legacy_skill_as_standard_mcp(legacy_adapter_cli) -> None:
    _BladeAPIHandler.calls = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), _BladeAPIHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    source_root = Path(
        os.environ.get("BLADE_TEST_SOURCE_ROOT", Path(__file__).parents[1])
    )
    script = (
        source_root
        / "host/src/blade_agent/host/skills/legacy_mcp_adapter.py"
    )
    params = StdioServerParameters(
        command=sys.executable,
        args=[str(script), "--skill", "org/demo"],
        env={
            **os.environ,
            "PATH": str(legacy_adapter_cli.parent) + os.pathsep + os.environ.get("PATH", ""),
            "BLADE_API_URL": f"http://127.0.0.1:{server.server_port}",
            "BLADE_API_TOKEN": "test-token",
            "BLADE_SESSION_ID": "session-1",
        },
    )
    try:
        async with Client(params) as client:
            listed = await client.list_tools()
            called = await client.call_tool("lookup", {"city": "上海"})
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)

    assert [tool.name for tool in listed.tools] == ["lookup"]
    assert called.is_error is False
    assert called.structured_content == {"city": "上海", "ok": True}
    assert [item[0] for item in _BladeAPIHandler.calls] == [
        "/api/sessions/session-1/skills:mcp-tools",
        "/api/sessions/session-1/skills:run-tool",
    ]
    assert all(item[2] == "Bearer test-token" for item in _BladeAPIHandler.calls)
    assert [item[1] for item in _BladeAPIHandler.calls] == [
        {"skill": "org/demo"},
        {"skill": "org/demo", "tool": "lookup", "args": {"city": "上海"}},
    ]
