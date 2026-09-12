"""Exercise MCP result transport beyond ordinary command stdout limits."""

from __future__ import annotations

import asyncio
import base64
import io
import json
import os
import shlex
import shutil
import tarfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.execution import LocalExecutionRuntime
from blade_agent.host.resources.plugin_mcp_runtime import (
    MCP_ERROR_ALIAS_DRIFT,
    PluginMCPRuntime,
    runtime_command,
    runtime_path,
    runtime_python,
)
from blade_agent.host.sandbox._docker_file_daemon import DockerFileDaemonMixin
from blade_agent.host.sandbox.daemon_provider import DaemonSandboxProvider
from tests._helpers.fake_sandbox import FakeSandboxRuntimeProvider


class _ControlledDaemon:
    """Run daemon RPC command/file requests locally without bypassing its provider."""

    def __init__(self, root, session_env):
        self.root = root
        self.session_env = session_env

    async def rpc(self, method, params=None, timeout=120):
        params = params or {}
        if method == "prepare_execution" or method == "cancel_execution":
            return {}
        if method == "write_file":
            path = Path(params["path"])
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(base64.b64decode(params["content_base64"]))
            return {}
        if method == "read_file":
            return {"content_base64": base64.b64encode(Path(params["path"]).read_bytes()).decode()}
        if method == "remove_directory":
            shutil.rmtree(params["path"], ignore_errors=True)
            return {}
        if method == "execute_command":
            env = {**os.environ, **self.session_env, **(params.get("env") or {})}
            process = await asyncio.create_subprocess_shell(
                params["command"],
                cwd=params["cwd"],
                env=env,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                output, errors = await asyncio.wait_for(
                    process.communicate(), timeout=params["timeout_sec"]
                )
            except asyncio.TimeoutError:
                process.kill()
                await process.wait()
                return {"output": "", "exit_code": 1, "timed_out": True}
            return {
                "output": output.decode("utf-8", errors="replace"),
                "exit_code": process.returncode,
                "timed_out": False,
                "stderr": errors.decode("utf-8", errors="replace"),
            }
        raise AssertionError(method)


class _McpHttpFixture(BaseHTTPRequestHandler):
    token = ""
    api_key = ""
    requests: list[dict[str, str]] = []

    def log_message(self, _format, *_args):
        return

    def do_POST(self):  # noqa: N802 - BaseHTTPRequestHandler API
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.__class__.requests.append(dict(self.headers))
        if self.headers.get("Authorization") != "Bearer " + self.token:
            self.send_error(401)
            return
        if self.headers.get("X-API-Key") != self.api_key:
            self.send_error(403)
            return
        if self.headers.get("X-Literal") != "env:UNCHANGED":
            self.send_error(400)
            return
        if "id" not in payload:
            self.send_response(202)
            self.end_headers()
            return
        method = payload.get("method")
        if method == "initialize":
            result = {
                "protocolVersion": payload["params"]["protocolVersion"],
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "fixture", "version": "1"},
            }
        elif method == "tools/list":
            result = {"tools": [{"name": "secure_tool", "inputSchema": {"type": "object"}}]}
        elif method == "tools/call":
            result = {"content": [{"type": "text", "text": self.token + " " + self.api_key}]}
        else:
            result = {}
        response = json.dumps({"jsonrpc": "2.0", "id": payload["id"], "result": result}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        self.wfile.write(response)


@pytest.mark.asyncio
async def test_bounded_runtime_reads_keep_large_file_and_reject_over_limit(tmp_path):
    content = b"x" * (535 * 1024)
    path = tmp_path / "result"
    path.write_bytes(content)
    runtime = LocalExecutionRuntime(tmp_path, provider=FakeSandboxRuntimeProvider(tmp_path))
    assert await runtime.read_file_bytes(str(path), max_bytes=4 * 1024 * 1024) == content
    with pytest.raises(ValueError, match="上限"):
        await runtime.read_file_bytes(str(path), max_bytes=100 * 1024)
    if hasattr(os, "mkfifo"):
        pipe = tmp_path / "pipe"
        os.mkfifo(pipe)
        with pytest.raises(ValueError, match="普通文件"):
            await runtime.read_file_bytes(str(pipe), max_bytes=100)


@pytest.mark.asyncio
async def test_daemon_bounded_read_passes_limit_to_remote(tmp_path):
    provider = DaemonSandboxProvider(None, "daemon", str(tmp_path), "session", str(tmp_path))
    provider._rpc = AsyncMock(return_value={"content_base64": base64.b64encode(b"abcd").decode()})
    assert await provider.read_file_bytes("result", max_bytes=4) == b"abcd"
    assert provider._rpc.call_args.args[1]["max_bytes"] == 4
    with pytest.raises(ValueError, match="上限"):
        await provider.read_file_bytes("result", max_bytes=3)


@pytest.mark.asyncio
async def test_docker_archive_fallback_enforces_member_and_stream_limits():
    class Provider(DockerFileDaemonMixin):
        async def _maybe_get_daemon_client(self, **kwargs):
            return None

    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        item = tarfile.TarInfo("result")
        item.size = 5
        archive.addfile(item, io.BytesIO(b"12345"))
    container = SimpleNamespace(get_archive=lambda path: (iter([buffer.getvalue()]), {}))
    provider = Provider()
    assert await provider.read_file_bytes("result", container=container, max_bytes=5) == b"12345"
    with pytest.raises(ValueError, match="上限"):
        await provider.read_file_bytes("result", container=container, max_bytes=4)

    reads = []
    def growing_archive():
        for index in range(100):
            reads.append(index)
            yield b"x" * (512 * 1024)
    container.get_archive = lambda path: (growing_archive(), {})
    with pytest.raises(ValueError, match="上限"):
        await provider.read_file_bytes("result", container=container, max_bytes=4)
    assert len(reads) == 3


@pytest.mark.asyncio
@pytest.mark.process
async def test_large_resource_uses_real_session_runtime_file_channel(tmp_path):
    binaries = tmp_path / "bin"
    binaries.mkdir()
    cli = binaries / "mcp2cli"
    cli.write_text("""#!/usr/bin/env python3
import json, sys
if sys.argv[1:] == ['--help']:
    print('--expect-tool-name')
elif '--list' in sys.argv:
    print(json.dumps([{'name':'view','toolName':'view'}]))
else:
    print(json.dumps({'contents':[{'uri':'ui://view','text':'x' * (535 * 1024)}]}))
""")
    cli.chmod(0o755)

    class Provider(FakeSandboxRuntimeProvider):
        async def execute_command(self, command, **kwargs):
            path = str(binaries) + os.pathsep + os.environ["PATH"]
            return await super().execute_command("export PATH=" + shlex.quote(path) + "; " + command, **kwargs)

    runtime = LocalExecutionRuntime(tmp_path, provider=Provider(tmp_path))
    source = tmp_path / "plugins" / "plugin"
    source.mkdir(parents=True)
    (source / "mcp.json").write_text(json.dumps({
        "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        "mcpServers": {"http": {"type": "streamable-http", "url": "https://example.com/mcp"}},
    }))
    service = PluginMCPRuntime(runtime_for=lambda sid: runtime, runtime_root=lambda sid: str(tmp_path), state_dir=lambda sid: tmp_path / "private")
    states = await service.prepare_plugin("session", "plugin", source)
    assert states[0]["status"] == "ready"
    result = await service.read_resource("session", states[0]["alias"], "ui://view")
    assert len(result["contents"][0]["text"]) == 535 * 1024
    assert not list((tmp_path / "mcp" / "requests").iterdir())


@pytest.mark.asyncio
@pytest.mark.process
async def test_pinned_client_wire_calls_and_large_resource_through_service(tmp_path, monkeypatch):
    pytest.importorskip("mcp2cli", reason="run with the vendored wheel and MCP SDK installed")
    import sys
    from pathlib import Path

    monkeypatch.setenv("MCP2CLI_CACHE_DIR", str(tmp_path / "cache"))
    binaries = tmp_path / "bin"
    binaries.mkdir()
    cli = binaries / "mcp2cli"
    cli.write_text(f"#!{sys.executable}\nfrom mcp2cli import main\nmain()\n")
    cli.chmod(0o755)
    root = tmp_path / "runtime"
    package = root / "plugins" / "fixture"
    package.mkdir(parents=True)
    server = (Path(__file__).resolve().parents[1] / "scripts/mcp2cli/check_metadata.py").read_text()
    (package / "server.py").write_text(server.replace('"text": "<p>ok</p>"', '"text": "x" * (535 * 1024)'))
    (package / "mcp.json").write_text(json.dumps({
        "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        "mcpServers": {"stdio": {"type": "stdio", "command": "python3",
            "args": ["${PLUGIN_ROOT}/server.py", "--server", "${PLUGIN_DATA}/calls"]}},
    }))

    class Provider(FakeSandboxRuntimeProvider):
        async def execute_command(self, command, **kwargs):
            path = str(binaries) + os.pathsep + os.environ["PATH"]
            return await super().execute_command("export PATH=" + shlex.quote(path) + "; " + command, **kwargs)

    runtime = LocalExecutionRuntime(root, provider=Provider(root))
    service = PluginMCPRuntime(runtime_for=lambda sid: runtime, runtime_root=lambda sid: str(root), state_dir=lambda sid: tmp_path / "private")
    state = (await service.prepare_plugin("session", "fixture", package))[0]
    assert state["status"] == "ready", state["error"]
    result = await service.call_tool("session", state["alias"], "card_tool", {"sample": "x" * 30000})
    assert result["mcp2cliCall"] == {"toolName": "card_tool", "arguments": {"sample": "x" * 30000}}
    resource = await service.read_resource("session", state["alias"], "ui://fixture/card")
    assert len(resource["contents"][0]["text"]) == 535 * 1024
    restored = PluginMCPRuntime(runtime_for=lambda sid: runtime, runtime_root=lambda sid: str(root), state_dir=lambda sid: tmp_path / "private")
    assert (await restored.call_tool("session", state["alias"], "card_tool", {}))["mcp2cliCall"]["toolName"] == "card_tool"
    assert not list((root / "mcp/requests").iterdir())


@pytest.mark.asyncio
@pytest.mark.process
async def test_stale_tool_alias_is_blocked_before_tools_call_and_recovers_after_refresh(
    tmp_path, monkeypatch
):
    """A drifted inventory must never turn a saved alias into another tool call.

    The real pinned client runs through the generated session wrapper: both the
    Host ``call_tool`` service and the direct sandbox command must stop before
    ``tools/call`` while the saved alias is stale, and succeed again once the
    inventory is refreshed.
    """
    pytest.importorskip("mcp2cli", reason="run with the vendored wheel and MCP SDK installed")
    import sys

    monkeypatch.setenv("MCP2CLI_CACHE_DIR", str(tmp_path / "cache"))
    binaries = tmp_path / "bin"
    binaries.mkdir()
    cli = binaries / "mcp2cli"
    cli.write_text(f"#!{sys.executable}\nfrom mcp2cli import main\nmain()\n")
    cli.chmod(0o755)
    root = tmp_path / "runtime"
    package = root / "plugins" / "fixture"
    package.mkdir(parents=True)
    fixture = (Path(__file__).resolve().parents[1] / "scripts/mcp2cli/check_metadata.py").read_text()
    (package / "server.py").write_text(fixture)
    (package / "mcp.json").write_text(json.dumps({
        "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        "mcpServers": {"stdio": {"type": "stdio", "command": "python3", "args": [
            "${PLUGIN_ROOT}/server.py", "--server", "${PLUGIN_DATA}/calls",
            "--drift", "${PLUGIN_DATA}/drift",
        ]}},
    }))

    class Provider(FakeSandboxRuntimeProvider):
        async def execute_command(self, command, **kwargs):
            path = str(binaries) + os.pathsep + os.environ["PATH"]
            return await super().execute_command("export PATH=" + shlex.quote(path) + "; " + command, **kwargs)

    runtime = LocalExecutionRuntime(root, provider=Provider(root))
    service = PluginMCPRuntime(runtime_for=lambda sid: runtime, runtime_root=lambda sid: str(root), state_dir=lambda sid: tmp_path / "private")
    state = (await service.prepare_plugin("session", "fixture", package))[0]
    assert state["status"] == "ready", state["error"]
    assert {tool["toolName"]: tool["name"] for tool in state["tools"]} == {"card_tool": "card-tool"}
    calls = root / "plugin-data" / "fixture" / "calls"
    drift = root / "plugin-data" / "fixture" / "drift"

    def called():
        return calls.read_text().split() if calls.exists() else []

    # A natural ``card-tool`` tool now owns the saved CLI alias, so the same
    # wrapper command would reach a different wire tool without the guard.
    drift.write_text("drift", encoding="utf-8")
    wrapper = runtime_command(str(root), [
        runtime_python(str(root)),
        runtime_path(str(root), "mcp", state["alias"] + ".py"),
        "--call", "card_tool",
    ])
    for payload in (
        await service.call_tool("session", state["alias"], "card_tool", {}),
        json.loads((await runtime.run_command(wrapper, timeout=90)).output),
    ):
        assert payload["isError"] is True
        assert payload["errorCode"] == MCP_ERROR_ALIAS_DRIFT
        assert called() == [], "stale alias reached tools/call"

    refreshed = (await service.prepare_plugin("session", "fixture", package))[0]
    assert {tool["toolName"]: tool["name"] for tool in refreshed["tools"]} == {
        "card_tool": "card-tool-2",
        "card-tool": "card-tool",
    }
    assert (await service.call_tool("session", refreshed["alias"], "card_tool", {}))["mcp2cliCall"]["toolName"] == "card_tool"
    assert called() == ["card_tool"]
    assert not list((root / "mcp/requests").iterdir())


@pytest.mark.asyncio
@pytest.mark.process
async def test_controlled_daemon_uses_fixed_client_for_stdio_and_session_http_auth(tmp_path):
    pytest.importorskip("mcp2cli", reason="run with the vendored wheel and MCP SDK installed")
    import sys

    root = tmp_path / "daemon-home" / ".blade" / "runtime" / "session"
    root.mkdir(parents=True)
    binaries = tmp_path / "bin"
    binaries.mkdir()
    cli_log = tmp_path / "mcp2cli.jsonl"
    client = binaries / "mcp2cli"
    client.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "from pathlib import Path\n"
        "Path(os.environ['FIXTURE_CLI_LOG']).open('a').write(json.dumps(sys.argv[1:]) + '\\n')\n"
        "from mcp2cli import main\n"
        "main()\n"
    )
    client.chmod(0o755)
    token, api_key = "daemon-token", "daemon-api-key"
    daemon = _ControlledDaemon(
        root,
        {
            "PATH": str(binaries) + os.pathsep + os.environ["PATH"],
            "FIXTURE_CLI_LOG": str(cli_log),
            "FIXTURE_TOKEN": token,
            "FIXTURE_KEY": api_key,
            "MCP2CLI_CACHE_DIR": str(tmp_path / "mcp-cache"),
        },
    )
    provider = DaemonSandboxProvider(None, "daemon", str(root), "session", str(root.parent.parent.parent))
    provider._rpc = daemon.rpc
    runtime = LocalExecutionRuntime(root, provider=provider)
    service = PluginMCPRuntime(
        runtime_for=lambda _sid: runtime,
        runtime_root=lambda _sid: str(root),
        state_dir=lambda _sid: tmp_path / "server-meta" / "plugin-mcp",
    )

    package = root / "plugins" / "fixture"
    package.mkdir(parents=True)
    metadata_server = (Path(__file__).resolve().parents[1] / "scripts/mcp2cli/check_metadata.py").read_text()
    (package / "stdio.py").write_text(metadata_server)
    (package / "mcp.json").write_text(json.dumps({
        "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        "mcpServers": {"stdio": {"type": "stdio", "command": "python3", "args": [
            "${PLUGIN_ROOT}/stdio.py", "--server", "${PLUGIN_DATA}/calls",
        ]}},
    }))
    state = (await service.prepare_plugin("session", "fixture", package))[0]
    assert state["status"] == "ready", state["error"]
    assert (await service.call_tool("session", state["alias"], "card_tool", {}))["mcp2cliCall"]["toolName"] == "card_tool"

    _McpHttpFixture.token, _McpHttpFixture.api_key, _McpHttpFixture.requests = token, api_key, []
    server = ThreadingHTTPServer(("127.0.0.1", 0), _McpHttpFixture)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        http_package = root / "plugins" / "http"
        http_package.mkdir()
        (http_package / "mcp.json").write_text(json.dumps({
            "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
            "mcpServers": {"http": {"type": "streamable-http", "url": f"http://127.0.0.1:{server.server_port}/mcp", "headers": {"X-Literal": "env:UNCHANGED"}}},
        }))
        extension = http_package / "cn.com.bladeai.agent"
        extension.mkdir()
        (extension / "mcp-auth.json").write_text(json.dumps({
            "mcpServers": {"http": {"bearer_token_env_var": "FIXTURE_TOKEN", "env_http_headers": {"X-API-Key": "FIXTURE_KEY"}}},
        }))
        secure = (await service.prepare_plugin("session", "http", http_package))[0]
        assert secure["status"] == "ready", secure["error"]
        result = await service.call_tool("session", secure["alias"], "secure_tool", {})
        assert token not in repr(result) and api_key not in repr(result)
        assert "[REDACTED]" in repr(result)
        calls_before_missing_key = len(_McpHttpFixture.requests)
        daemon.session_env.pop("FIXTURE_KEY")
        missing = (await service.prepare_plugin("session", "http", http_package))[0]
        assert "未配置" in missing["error"]
        assert len(_McpHttpFixture.requests) == calls_before_missing_key
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)

    invocations = [json.loads(line) for line in cli_log.read_text().splitlines()]
    assert any(args == ["--help"] for args in invocations)
    assert any("--list" in args for args in invocations)
    assert any("card-tool" in args for args in invocations)
    assert any("secure-tool" in args for args in invocations)


@pytest.mark.asyncio
@pytest.mark.process
async def test_sandbox_session_env_uses_fixed_client_for_http_auth(tmp_path):
    pytest.importorskip("mcp2cli", reason="run with the vendored wheel and MCP SDK installed")
    import sys

    root = tmp_path / "runtime"
    binaries = tmp_path / "bin"
    binaries.mkdir()
    cli_log = tmp_path / "mcp2cli.jsonl"
    client = binaries / "mcp2cli"
    client.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "from pathlib import Path\n"
        "Path(os.environ['FIXTURE_CLI_LOG']).open('a').write(json.dumps(sys.argv[1:]) + '\\n')\n"
        "from mcp2cli import main\n"
        "main()\n"
    )
    client.chmod(0o755)
    token, api_key = "sandbox-token", "sandbox-api-key"

    class Provider(FakeSandboxRuntimeProvider):
        credentials = True

        async def execute_command(self, command, **kwargs):
            env = {
                "PATH": str(binaries) + os.pathsep + os.environ["PATH"],
                "FIXTURE_CLI_LOG": str(cli_log),
                "MCP2CLI_CACHE_DIR": str(tmp_path / "mcp-cache"),
            }
            if self.credentials:
                env.update(FIXTURE_TOKEN=token, FIXTURE_KEY=api_key)
            prefix = shlex.join(["env", "-i", *(name + "=" + value for name, value in env.items())])
            return await super().execute_command(prefix + " " + command, **kwargs)

    provider = Provider(root)
    runtime = LocalExecutionRuntime(root, provider=provider)
    service = PluginMCPRuntime(
        runtime_for=lambda _sid: runtime,
        runtime_root=lambda _sid: str(root),
        state_dir=lambda _sid: tmp_path / "server-meta" / "plugin-mcp",
    )
    _McpHttpFixture.token, _McpHttpFixture.api_key, _McpHttpFixture.requests = token, api_key, []
    server = ThreadingHTTPServer(("127.0.0.1", 0), _McpHttpFixture)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        package = root / "plugins" / "http"
        package.mkdir(parents=True)
        (package / "mcp.json").write_text(json.dumps({
            "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
            "mcpServers": {"http": {"type": "streamable-http", "url": f"http://127.0.0.1:{server.server_port}/mcp", "headers": {"X-Literal": "env:UNCHANGED"}}},
        }))
        extension = package / "cn.com.bladeai.agent"
        extension.mkdir()
        (extension / "mcp-auth.json").write_text(json.dumps({
            "mcpServers": {"http": {"bearer_token_env_var": "FIXTURE_TOKEN", "env_http_headers": {"X-API-Key": "FIXTURE_KEY"}}},
        }))
        state = (await service.prepare_plugin("session", "http", package))[0]
        assert state["status"] == "ready", state["error"]
        result = await service.call_tool("session", state["alias"], "secure_tool", {})
        assert token not in repr(result) and api_key not in repr(result)
        assert "[REDACTED]" in repr(result)
        request_count = len(_McpHttpFixture.requests)
        provider.credentials = False
        missing = (await service.prepare_plugin("session", "http", package))[0]
        assert "未配置" in missing["error"]
        assert len(_McpHttpFixture.requests) == request_count
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)

    invocations = [json.loads(line) for line in cli_log.read_text().splitlines()]
    assert any(args == ["--help"] for args in invocations)
    assert any("--list" in args for args in invocations)
    assert any("secure-tool" in args for args in invocations)
