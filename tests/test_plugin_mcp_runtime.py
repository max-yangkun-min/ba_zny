from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest

from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.host.resources.plugin_mcp_runtime import (
    MCP_ERROR_DISCOVERY,
    MCP_ERROR_MALFORMED,
    MCP_ERROR_SDK_MISMATCH,
    MCP_ERROR_TIMEOUT,
    PLUGIN_MCP_UNSUPPORTED_RUNTIME,
    PluginMCPRuntime,
    PluginMCPUnsupportedRuntimeError,
)


class Runtime:
    def __init__(self, results):
        self.results = iter(results)
        self.commands = []
        self.writes = {}
        # 每次真正执行 mcp2cli 时，已发布的入口脚本用的是哪一代 SDK。
        self.effective_generations = []

    def published_generations(self):
        import re

        return sorted({
            match.group(1)
            for path, content in self.writes.items()
            if path.endswith(".py")
            for match in [re.search(r'"sdk_generation":\s*"(\d)"', content)]
            if match
        })

    async def write_file_confined(self, path, content, *, root):
        assert path.startswith(root + "/")
        self.writes[path] = content

    async def run_command(self, command, **kwargs):
        import ast
        import shlex

        assert kwargs["timeout"] in {5, 75, 90}
        if "import os; os.replace(" in command:
            call = ast.parse(shlex.split(command)[2]).body[1].value
            source, target = (ast.literal_eval(arg) for arg in call.args)
            self.writes[target] = self.writes.pop(source)
            return ExecuteResult("", 0)
        if "unlink(missing_ok=True)" in command:
            for statement in ast.parse(shlex.split(command)[2]).body[1:]:
                path = ast.literal_eval(statement.value.func.value.args[0])
                self.writes.pop(path, None)
            return ExecuteResult("", 0)
        self.commands.append(command)
        if "--discover" in command:
            self.effective_generations.append(self.published_generations())
        result = next(self.results)
        if isinstance(result, BaseException):
            raise result
        arguments = shlex.split(command)
        self.writes[arguments[arguments.index("--output-file") + 1]] = result.output
        return ExecuteResult("{}", result.exit_code, timed_out=result.timed_out)

    async def read_file_bytes(self, path, *, max_bytes):
        if path not in self.writes:
            raise FileNotFoundError(path)
        content = self.writes[path].encode("utf-8")
        if len(content) > max_bytes:
            raise ValueError("file too large")
        return content


def service(tmp_path, runtime):
    return PluginMCPRuntime(
        runtime_for=lambda sid: runtime,
        runtime_root=lambda sid: f"/runtime/{sid}",
        state_dir=lambda sid: tmp_path / "private" / sid,
    )


def daemon_service(tmp_path):
    from blade_agent.host.sandbox.daemon_provider import DaemonSandboxProvider

    rpc_calls = []

    class Registry:
        async def send_request(self, *args, **kwargs):
            rpc_calls.append((args, kwargs))
            return {"ok": True}

    provider = DaemonSandboxProvider(
        Registry(), "daemon", "/daemon/workspace/session", "session", "/home/user"
    )
    runtime = SimpleNamespace(
        sandbox=SimpleNamespace(provider=provider),
        commands=[],
    )
    return service(tmp_path, runtime), runtime, rpc_calls


def package(tmp_path, servers):
    path = tmp_path / "package"
    path.mkdir(exist_ok=True)
    (path / "mcp.json").write_text(json.dumps({
        "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        "mcpServers": servers,
    }))
    return path


TOOLS = [{
    "name": "get-customer", "toolName": "get_customer", "description": "Customer query",
    "inputSchema": {"type": "object"}, "annotations": {"readOnlyHint": True},
    "meta": {"ui": {"resourceUri": "ui://customer", "visibility": ["app"]}},
}]


@pytest.mark.asyncio
async def test_daemon_runtime_is_rejected_without_rpc_or_descriptor_exposure(tmp_path):
    prepared, runtime, rpc_calls = daemon_service(tmp_path)
    state_dir = tmp_path / "private" / "session"
    state_dir.mkdir(parents=True)
    (state_dir / "mcp-old.json").write_text(json.dumps({
        "alias": "mcp-old",
        "plugin": "plugin",
        "server": "crm",
        "command": "/daemon/workspace/session/mcp/mcp-old.py",
    }))
    source = package(tmp_path, {"crm": {"type": "stdio", "command": "crm"}})

    with pytest.raises(
        PluginMCPUnsupportedRuntimeError,
        match=PLUGIN_MCP_UNSUPPORTED_RUNTIME,
    ):
        await prepared.prepare_plugin("session", "plugin", source)
    with pytest.raises(
        PluginMCPUnsupportedRuntimeError,
        match=PLUGIN_MCP_UNSUPPORTED_RUNTIME,
    ):
        prepared.snapshot("session")
    for operation in (
        lambda: prepared.legacy_cli_source_for_command("session", "anything", "tool"),
        lambda: prepared.read_resource("session", "mcp-old", "ui://customer"),
        lambda: prepared.call_tool("session", "mcp-old", "tool", {}),
    ):
        with pytest.raises(
            PluginMCPUnsupportedRuntimeError,
            match=PLUGIN_MCP_UNSUPPORTED_RUNTIME,
        ):
            result = operation()
            if hasattr(result, "__await__"):
                await result

    assert runtime.commands == []
    assert rpc_calls == []
    # The persisted daemon workspace path was never returned to the caller.


@pytest.mark.asyncio
async def test_discovery_restores_source_and_full_metadata_without_execution(tmp_path):
    runtime = Runtime([
        ExecuteResult(json.dumps(TOOLS), 0),
        ExecuteResult('{"content":[]}', 0),
        ExecuteResult('{"contents":[]}', 0),
    ])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"crm": {"type": "stdio", "command": "crm"}})
    states = await prepared.prepare_plugin("session", "plugin", source)
    assert states[0]["tools"] == TOOLS
    alias = states[0]["alias"]
    assert "--discover --json" in runtime.commands[0]
    assert len(runtime.writes) == 1
    restored = service(tmp_path, runtime)
    assert restored.snapshot("session") == states
    assert len(runtime.commands) == 1
    # No selected-plugin lookup: a persisted historical card retains its source.
    assert await restored.call_tool("session", alias, "get_customer", {"id": "a'$(bad)"}) == {"content": []}
    assert "--call get_customer --stdin" in runtime.commands[-1]
    assert await restored.read_resource("session", alias, "ui://customer") == {"contents": []}
    assert "--read-resource ui://customer" in runtime.commands[-1]
    with pytest.raises(ValueError, match="当前会话"):
        await restored.call_tool("other", alias, "get_customer", {})
    with pytest.raises(ValueError, match="不属于"):
        await restored.call_tool("session", alias, "unlisted_tool", {})


@pytest.mark.asyncio
async def test_discovery_failure_isolated_and_retry_retains_descriptor(tmp_path):
    runtime = Runtime([
        RuntimeError("secret-do-not-copy"), ExecuteResult(json.dumps(TOOLS), 0),
        ExecuteResult(json.dumps(TOOLS), 0), ExecuteResult(json.dumps(TOOLS), 0),
    ])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {
        "bad": {"type": "stdio", "command": "original"},
        "good": {"type": "stdio", "command": "good"},
    })
    states = await prepared.prepare_plugin("session", "plugin", source)
    by_name = {state["server"]: state for state in states}
    assert by_name["bad"]["error"]
    assert by_name["good"]["error"] is None
    assert "secret-do-not-copy" not in json.dumps(states)
    # Retrying discovery does not silently update a saved server's config.
    source = package(tmp_path, {
        "bad": {"type": "stdio", "command": "replacement"},
        "good": {"type": "stdio", "command": "good"},
    })
    states = await prepared.prepare_plugin("session", "plugin", source)
    by_name = {state["server"]: state for state in states}
    assert by_name["bad"]["config"]["command"] == "original"
    assert all(state["error"] is None for state in states)


@pytest.mark.asyncio
async def test_discovery_failure_codes_timeout_and_malformed_are_stable(tmp_path):
    runtime = Runtime([
        ExecuteResult("", 1, timed_out=True),
        ExecuteResult("not-json", 0),
    ])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"crm": {"type": "stdio", "command": "crm"}})

    timeout_state = (await prepared.prepare_plugin("session", "plugin", source))[0]
    assert timeout_state["error_code"] == MCP_ERROR_TIMEOUT
    malformed_state = (await prepared.prepare_plugin("session", "plugin", source))[0]
    assert malformed_state["error_code"] == MCP_ERROR_MALFORMED


@pytest.mark.asyncio
async def test_identical_discovery_appends_one_revision_only(tmp_path):
    runtime = Runtime([
        ExecuteResult(json.dumps(TOOLS), 0),
        ExecuteResult(json.dumps(TOOLS), 0),
    ])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"crm": {"type": "stdio", "command": "crm"}})

    first = (await prepared.prepare_plugin("session", "plugin", source))[0]
    second = (await prepared.prepare_plugin("session", "plugin", source))[0]
    assert first["revision"] == second["revision"]
    assert second["revision_history"] == [first["revision"]]


@pytest.mark.asyncio
async def test_cancelled_discovery_keeps_recoverable_state_and_propagates(tmp_path):
    runtime = Runtime([asyncio.CancelledError(), ExecuteResult(json.dumps(TOOLS), 0)])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"crm": {"type": "stdio", "command": "crm"}})
    with pytest.raises(asyncio.CancelledError):
        await prepared.prepare_plugin("session", "plugin", source)
    state = next(state for state in prepared.snapshot("session") if state["server"] == "crm")
    assert "取消" in state["error"]
    assert state["config"]["command"] == "crm"
    assert (await prepared.prepare_plugin("session", "plugin", source))[0]["error"] is None


@pytest.mark.asyncio
async def test_cancelled_discovery_persists_machine_readable_error(tmp_path):
    runtime = Runtime([asyncio.CancelledError(), ExecuteResult(json.dumps(TOOLS), 0)])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"crm": {"type": "stdio", "command": "crm"}})
    with pytest.raises(asyncio.CancelledError):
        await prepared.prepare_plugin("session", "plugin", source)
    cancelled = prepared.snapshot("session")[0]
    assert cancelled["error_code"] == "mcp_cancelled"
    state = (await prepared.prepare_plugin("session", "plugin", source))[0]
    # A successful explicit retry clears the cancellation marker.
    assert state["error"] is None


@pytest.mark.asyncio
async def test_cancelling_a_blocked_state_save_records_cancelled_state_after_the_write_drains(tmp_path):
    import threading

    entered = threading.Event()
    release = threading.Event()
    cancelled_entered = threading.Event()
    release_cancelled = threading.Event()
    writes = 0

    def mutation(session_id, operation):
        nonlocal writes
        writes += 1
        if writes == 1:
            entered.set()
            assert release.wait(2)
        elif writes == 2:
            cancelled_entered.set()
            assert release_cancelled.wait(2)
        return operation()

    runtime = Runtime([ExecuteResult(json.dumps(TOOLS), 0)])
    prepared = PluginMCPRuntime(
        runtime_for=lambda sid: runtime,
        runtime_root=lambda sid: f"/runtime/{sid}",
        state_dir=lambda sid: tmp_path / "private" / sid,
        mutation=mutation,
    )
    source = package(tmp_path, {"crm": {"type": "stdio", "command": "crm"}})
    task = asyncio.create_task(prepared.prepare_plugin("session", "plugin", source))
    assert await asyncio.to_thread(entered.wait, 1)

    task.cancel()
    await asyncio.sleep(0)
    assert not task.done()
    release.set()
    assert await asyncio.to_thread(cancelled_entered.wait, 1)
    task.cancel()
    await asyncio.sleep(0)
    assert not task.done()
    release_cancelled.set()
    with pytest.raises(asyncio.CancelledError):
        await task

    state = next(state for state in prepared.snapshot("session") if state["server"] == "crm")
    assert state["status"] == "error"
    assert "取消" in state["error"]


def test_forget_session_releases_only_its_plugin_locks(tmp_path):
    prepared = service(tmp_path, Runtime([]))
    prepared._locks[("old", "one")] = asyncio.Lock()
    prepared._locks[("old", "two")] = asyncio.Lock()
    prepared._locks[("active", "one")] = asyncio.Lock()

    prepared.forget_session("old")

    assert set(prepared._locks) == {("active", "one")}


'''REMOVED daemon plugin publish tests; plugin MCP is sandbox-only.'''
'''
    import base64
    import shlex
    import shutil
    from types import SimpleNamespace

    from blade_agent.server import deps
    from blade_agent.server.routes import _daemon_session_assets as assets
    from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime

    home = tmp_path / "daemon"
    source = tmp_path / "source"
    source.mkdir()
    (source / "run").write_bytes(b"#!/bin/sh\necho test\n")
    (source / "run").chmod(0o6755)
    (source / "data").write_bytes(b"\x00\xff")
    (source / "empty").mkdir()
    for index in range(497):
        (source / (f"folder-{index}-" + "x" * 53)).mkdir()
    target = home / ".blade/runtime/session/plugins/plugin"
    target.mkdir(parents=True)
    (target / "data").write_bytes(b"user modification")
    runtime = ProjectRuntime(runtime_type="daemon", home_path=str(home), daemon_id="daemon")
    binding = SimpleNamespace(runtime_type="daemon", daemon_id="daemon")
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda sid: binding))
    monkeypatch.setattr(assets, "_daemon_runtime", lambda user, daemon: runtime)

    async def rpc(runtime, method, params):
        path = Path(params["path"])
        if method == "write_file":
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(base64.b64decode(params["content_base64"]))
        elif method == "path_info":
            return {"exists": path.exists()}
        elif method == "remove_directory":
            shutil.rmtree(path)
        else:
            pytest.fail(method)

    async def run(command, *, timeout):
        assert timeout == 75
        assert len(command) < 1000  # The 500-entry descriptor must not be in argv.
        # Execute only the platform-generated publish program, never plugin code.
        exec(Path(shlex.split(command)[1]).read_text(), {})
        return ExecuteResult("", 0)

    monkeypatch.setattr(assets, "daemon_request", rpc)
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(index=SimpleNamespace(get=lambda sid: SimpleNamespace(user_id="user"))),
        _instruction_runtime_for_session=lambda sid: SimpleNamespace(run_command=run),
    )
    await assets.prepare_plugin_on_daemon(engine, "session", "plugin", source)
    assert (target / "run").read_bytes() == (source / "run").read_bytes()
    assert (target / "run").stat().st_mode & 0o7777 == 0o755
    assert (target / "data").read_bytes() == b"user modification"
    assert (target / "empty").is_dir()
    assert not list((home / ".blade/runtime/session").glob(".mcp-stage-*"))
    (target / "run").write_text("user script")
    await assets.prepare_plugin_on_daemon(engine, "session", "plugin", source)
    assert (target / "run").read_text() == "user script"
    (source / "one-too-many").mkdir()
    with pytest.raises(assets.DaemonAssetTooLargeError, match="上限"):
        await assets.prepare_plugin_on_daemon(engine, "session", "too-many", source)
    assert not (target.parent / "too-many").exists()


@pytest.mark.asyncio
async def test_daemon_plugin_publish_rejects_symlinked_source_and_target(tmp_path, monkeypatch):
    import base64
    import shlex
    import shutil
    from types import SimpleNamespace

    from blade_agent.server import deps
    from blade_agent.server.routes import _daemon_session_assets as assets
    from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime

    home = tmp_path / "daemon"
    source = tmp_path / "source"
    source.mkdir()
    (source / "run").write_text("#!/bin/sh\n")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret").write_text("outside")
    link = source / "link"
    link.symlink_to(outside, target_is_directory=True)
    runtime = ProjectRuntime(runtime_type="daemon", home_path=str(home), daemon_id="daemon")
    binding = SimpleNamespace(runtime_type="daemon", daemon_id="daemon")
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda sid: binding))
    monkeypatch.setattr(assets, "_daemon_runtime", lambda user, daemon: runtime)

    async def rpc(runtime, method, params):
        path = Path(params["path"])
        if method == "write_file":
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(base64.b64decode(params["content_base64"]))
        elif method == "path_info":
            return {"exists": path.exists()}
        elif method == "remove_directory":
            shutil.rmtree(path)
        else:
            pytest.fail(method)

    async def run(command, *, timeout):
        exec(Path(shlex.split(command)[1]).read_text(), {})
        return ExecuteResult("", 0)

    monkeypatch.setattr(assets, "daemon_request", rpc)
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(index=SimpleNamespace(get=lambda sid: SimpleNamespace(user_id="user"))),
        _instruction_runtime_for_session=lambda sid: SimpleNamespace(run_command=run),
    )
    with pytest.raises(ValueError, match="符号链接"):
        await assets.prepare_plugin_on_daemon(engine, "session", "source-link", source)

    link.unlink()
    target = home / ".blade/runtime/session/plugins/target-link"
    redirected = home / ".blade/runtime/session/plugin-data/other"
    target.parent.mkdir(parents=True)
    redirected.mkdir(parents=True)
    target.symlink_to(redirected, target_is_directory=True)
    with pytest.raises(ValueError, match="发布目录不允许符号链接"):
        await assets.prepare_plugin_on_daemon(engine, "session", "target-link", source)
    assert not list(redirected.iterdir())

    target.unlink()
    plugins = target.parent
    plugins.rmdir()
    ancestor_target = home / ".blade/runtime/session/plugin-data/ancestor"
    ancestor_target.mkdir()
    plugins.symlink_to(ancestor_target, target_is_directory=True)
    with pytest.raises(ValueError, match="发布目录不允许符号链接"):
        await assets.prepare_plugin_on_daemon(engine, "session", "ancestor-link", source)
    assert not (ancestor_target / "ancestor-link").exists()


def test_daemon_plugin_reader_rejects_a_replaced_package_ancestor(tmp_path):
    import shutil

    from blade_agent.server.routes import _daemon_session_assets as assets

    package = tmp_path / "runtime" / "plugins" / "plugin"
    package.mkdir(parents=True)
    payload = package / "payload"
    payload.write_text("inside")
    # This is the pre-read containment observation that must not authorize a
    # later reopen after a sandbox swaps the package ancestor.
    assert payload.resolve().is_relative_to(package.resolve())
    outside_plugins = tmp_path / "outside-plugins"
    (outside_plugins / "plugin").mkdir(parents=True)
    (outside_plugins / "plugin" / "payload").write_text("outside-secret")
    plugins = package.parent
    shutil.rmtree(plugins)
    plugins.symlink_to(outside_plugins, target_is_directory=True)

    with pytest.raises(OSError):
        assets._read_regular_file_no_follow(package, Path("payload"), 1024)


'''

@pytest.mark.asyncio
async def test_runtime_protocol_errors_keep_redacted_message_and_app_result(tmp_path):
    error = {"isError": True, "content": [{"type": "text", "text": "MCP 认证失败，请检查环境变量 CRM_TOKEN"}]}
    runtime = Runtime([
        ExecuteResult(json.dumps(error), 1),
        ExecuteResult(json.dumps(TOOLS), 0),
        ExecuteResult(json.dumps(error), 1),
    ])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"crm": {"type": "stdio", "command": "crm"}})
    states = await prepared.prepare_plugin("session", "plugin", source)
    assert states[0]["error"] == error["content"][0]["text"]
    states = await prepared.prepare_plugin("session", "plugin", source)
    assert await prepared.call_tool("session", states[0]["alias"], "get_customer", {}) == error


@pytest.mark.asyncio
async def test_metadata_write_uses_session_mutation_guard_after_discovery(tmp_path):
    import shutil

    exists = True
    state_dir = tmp_path / "private" / "session"
    runtime = Runtime([])

    def mutate(session_id, operation):
        if not exists:
            raise ValueError("会话不存在")
        return operation()

    async def run(command, **kwargs):
        nonlocal exists
        if "os.replace(" in command or "unlink(missing_ok=True)" in command:
            return ExecuteResult("", 0)
        # Simulate another worker deleting the session while list is in flight.
        exists = False
        shutil.rmtree(state_dir)
        import shlex
        arguments = shlex.split(command)
        runtime.writes[arguments[arguments.index("--output-file") + 1]] = json.dumps(TOOLS)
        return ExecuteResult("{}", 0)

    runtime.run_command = run
    prepared = PluginMCPRuntime(
        runtime_for=lambda sid: runtime,
        runtime_root=lambda sid: "/runtime/session",
        state_dir=lambda sid: state_dir,
        mutation=mutate,
    )
    source = package(tmp_path, {"crm": {"type": "stdio", "command": "crm"}})
    with pytest.raises(ValueError, match="会话不存在"):
        await prepared.prepare_plugin("session", "plugin", source)
    assert not state_dir.exists()


def test_windows_paths_and_arguments_use_powershell_without_text_pipes():
    from blade_agent.host.resources.plugin_mcp_runtime import runtime_command, runtime_path, runtime_python_script

    root = "C:/Users/O'Neil/.blade/runtime/session"
    assert runtime_path(root, "mcp", "entry.py") == "C:\\Users\\O'Neil\\.blade\\runtime\\session\\mcp\\entry.py"
    assert runtime_command(root, ["python", "C:\\Users\\O'Neil\\entry.py", "--help"]) == "python 'C:\\Users\\O''Neil\\entry.py' '--help'"
    source = 'print("中文")'
    command = runtime_python_script(root, source)
    assert source.encode("utf-8").hex() in command
    assert '"' not in command


@pytest.mark.asyncio
async def test_source_requires_registered_entry_and_receipt_tool_name(tmp_path):
    runtime = Runtime([ExecuteResult(json.dumps(TOOLS), 0)])
    prepared = service(tmp_path, runtime)
    states = await prepared.prepare_plugin("session", "plugin", package(tmp_path, {
        "crm": {"type": "stdio", "command": "crm"},
    }))
    command = states[0]["command"] + " --input-file /runtime/session/mcp/requests/id.json --call get_customer --stdin"
    assert prepared.legacy_cli_source_for_command("session", command, "get_customer")[0]["alias"] == states[0]["alias"]
    assert prepared.legacy_cli_source_for_command("session", command + " 2>&1", "get_customer")[0]["alias"] == states[0]["alias"]
    assert prepared.legacy_cli_source_for_command("session", command, "other") is None
    assert prepared.legacy_cli_source_for_command("other", command, "get_customer") is None
    for compound in (command + " &", command + " ; true", "echo anything | " + command, command + " $(echo bad)",
                     command + " > /tmp/result 2>&1", command + " 2>&1; echo forged", command + " 'unterminated 2>&1"):
        assert prepared.legacy_cli_source_for_command("session", compound, "get_customer") is None

    windows = PluginMCPRuntime(
        runtime_for=lambda sid: runtime,
        runtime_root=lambda sid: "C:/Users/O'Brien/runtime/session",
        state_dir=lambda sid: tmp_path / "private" / sid,
    )
    prefix = windows._command("session", states[0])
    assert windows.legacy_cli_source_for_command("session", prefix + " '--call' 'get_customer' '--stdin'", "get_customer")
    assert windows.legacy_cli_source_for_command("session", prefix.replace("O''Brien", "OBrien") + " '--call' 'get_customer'", "get_customer") is None
    assert windows.legacy_cli_source_for_command("session", prefix + " '--call' 'get_customer'; 'other'", "get_customer") is None


@pytest.mark.parametrize(("source_line", "expected"), [
    ("from mcp.server.fastmcp import FastMCP\nmcp = FastMCP('x')\n", "1"),
    ("from mcp.server.mcpserver import MCPServer\n", "2"),
    ("import httpx\n", None),
])
def test_sdk_generation_sniff_reads_the_plugin_entry(tmp_path, source_line, expected):
    config = {"type": "stdio", "command": "python3", "args": ["${PLUGIN_ROOT}/server.py"]}
    source = package(tmp_path, {"server": config})
    (source / "server.py").write_text(source_line)

    assert PluginMCPRuntime._detect_sdk_generation(source, config) == expected
    assert PluginMCPRuntime._detect_sdk_generation(source, {"type": "streamable-http", "url": "http://x/mcp"}) is None


@pytest.mark.asyncio
async def test_discovery_retries_with_the_generation_the_server_needs(tmp_path):
    mismatch = ExecuteResult(json.dumps({
        "isError": True,
        "errorCode": "mcp_sdk_mismatch",
        "sdkGeneration": "1",
        "content": [{"type": "text", "text": "MCP server 需要 MCP SDK 1.x 运行"}],
    }), 1)
    runtime = Runtime([mismatch, ExecuteResult(json.dumps(TOOLS), 0)])
    prepared = service(tmp_path, runtime)
    # 入口不是 .py（无法嗅探）→ 先按 2.x 基线跑，失败后按需要的代重试。
    source = package(tmp_path, {"legacy": {"type": "stdio", "command": "legacy-server"}})

    state = (await prepared.prepare_plugin("session", "plugin", source))[0]

    assert state["sdk_generation"] == "1"
    assert state["error"] is None
    assert state["tools"] == TOOLS
    # 换代必须发生在重试的发现之前：两次发现实际跑的是 2.x → 1.x 的入口脚本。
    assert runtime.effective_generations == [["2"], ["1"]]
    assert runtime.published_generations() == ["1"]


@pytest.mark.asyncio
async def test_detected_generation_is_baked_without_a_probe(tmp_path):
    runtime = Runtime([ExecuteResult(json.dumps(TOOLS), 0)])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"legacy": {"type": "stdio", "command": "python3", "args": ["${PLUGIN_ROOT}/server.py"]}})
    (source / "server.py").write_text("from mcp.server.fastmcp import FastMCP\n")

    state = (await prepared.prepare_plugin("session", "plugin", source))[0]

    assert state["sdk_generation"] == "1"
    assert state["error"] is None
    assert runtime.effective_generations == [["1"]]
    assert runtime.published_generations() == ["1"]


@pytest.mark.asyncio
async def test_remote_http_mismatch_text_does_not_trigger_a_generation_retry(tmp_path):
    mismatch = ExecuteResult(json.dumps({
        "isError": True,
        "errorCode": "mcp_sdk_mismatch",
        "sdkGeneration": "1",
        "content": [{"type": "text", "text": "upstream 报错"}],
    }), 1)
    # 只准备两份结果：一次发现 + 一次调用。若调用被误判为本地代次错配而重试，
    # Runtime 会取空并让用例失败。
    runtime = Runtime([ExecuteResult(json.dumps(TOOLS), 0), mismatch])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"remote": {"type": "streamable-http", "url": "http://localhost/mcp"}})
    state = (await prepared.prepare_plugin("session", "plugin", source))[0]

    payload = await prepared.read_resource("session", state["alias"], "ui://customer")

    assert payload["errorCode"] == "mcp_sdk_mismatch"
    assert state.get("sdk_generation", "2") == "2"


def test_sdk_generation_sniff_refuses_symlinks_and_oversized_files(tmp_path):
    """插件包对沙盒可写：不跟随包内链接，也不做大文件读取。"""
    config = {"type": "stdio", "command": "python3", "args": ["${PLUGIN_ROOT}/server.py"]}
    source = package(tmp_path, {"server": config})
    outside = tmp_path / "outside.py"
    outside.write_text("from mcp.server.fastmcp import FastMCP\n")
    (source / "server.py").symlink_to(outside)

    assert PluginMCPRuntime._detect_sdk_generation(source, config) is None

    (source / "server.py").unlink()
    (source / "server.py").write_text("x" * (64 * 1024 + 1) + "\nfrom mcp.server.fastmcp import FastMCP\n")

    assert PluginMCPRuntime._detect_sdk_generation(source, config) is None


@pytest.mark.asyncio
async def test_stored_generation_is_not_re_sniffed(tmp_path, monkeypatch):
    def explode(cls, *args, **kwargs):
        raise AssertionError("已存代次不应再嗅探")

    monkeypatch.setattr(PluginMCPRuntime, "_detect_sdk_generation", classmethod(explode))
    runtime = Runtime([ExecuteResult(json.dumps(TOOLS), 0)])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"legacy": {"type": "stdio", "command": "python3", "args": ["${PLUGIN_ROOT}/server.py"]}})
    (source / "server.py").write_text("from mcp.server.fastmcp import FastMCP\n")
    state_dir = tmp_path / "private" / "session"
    state_dir.mkdir(parents=True)
    alias = PluginMCPRuntime.alias("session", "plugin", "legacy")
    (state_dir / (alias + ".json")).write_text(json.dumps({
        "alias": alias, "plugin": "plugin", "server": "legacy",
        "config": {"type": "stdio", "command": "python3", "args": ["${PLUGIN_ROOT}/server.py"]},
        "auth": {}, "tools": [], "sdk_generation": "2",
    }))

    state = (await prepared.prepare_plugin("session", "plugin", source))[0]

    assert state["sdk_generation"] == "2"
    assert runtime.effective_generations == [["2"]]


def test_sniff_treats_unreadable_candidates_as_missing(tmp_path, monkeypatch):
    from blade_agent.host.resources import plugin_mcp_runtime as module

    config = {"type": "stdio", "command": "python3", "args": ["${PLUGIN_ROOT}/server.py"]}
    source = package(tmp_path, {"server": config})
    (source / "server.py").write_text("from mcp.server.fastmcp import FastMCP\n")

    def boom(path, cap):
        raise OSError("EIO")

    monkeypatch.setattr(module, "read_manifest_bytes", boom)

    assert PluginMCPRuntime._detect_sdk_generation(source, config) is None


@pytest.mark.asyncio
async def test_failed_rebuild_does_not_persist_the_flipped_generation(tmp_path, monkeypatch):
    mismatch = ExecuteResult(json.dumps({
        "isError": True,
        "errorCode": "mcp_sdk_mismatch",
        "sdkGeneration": "1",
        "content": [{"type": "text", "text": "需要 1.x"}],
    }), 1)
    runtime = Runtime([ExecuteResult(json.dumps(TOOLS), 0), mismatch])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"remote": {"type": "stdio", "command": "legacy-server"}})
    state = (await prepared.prepare_plugin("session", "plugin", source))[0]
    assert state["sdk_generation"] == "2"

    async def fail_materialize(*args, **kwargs):
        raise RuntimeError("publish failed")

    monkeypatch.setattr(prepared, "_materialize", fail_materialize)

    with pytest.raises(RuntimeError):
        await prepared.read_resource("session", state["alias"], "ui://customer")

    saved = json.loads((tmp_path / "private" / "session" / (state["alias"] + ".json")).read_text())
    assert saved["sdk_generation"] == "2"


def _mismatch(generation: str) -> ExecuteResult:
    return ExecuteResult(json.dumps({
        "isError": True,
        "errorCode": "mcp_sdk_mismatch",
        "sdkGeneration": generation,
        "content": [{"type": "text", "text": f"MCP server 需要 MCP SDK {generation}.x 运行"}],
    }), 1)


@pytest.mark.asyncio
async def test_generation_retry_happens_only_once(tmp_path):
    runtime = Runtime([_mismatch("1"), _mismatch("1")])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"legacy": {"type": "stdio", "command": "legacy-server"}})

    state = (await prepared.prepare_plugin("session", "plugin", source))[0]

    assert len(runtime.commands) == 2
    assert state["error_code"] == MCP_ERROR_SDK_MISMATCH
    saved = json.loads((tmp_path / "private" / "session" / (state["alias"] + ".json")).read_text())
    assert saved["sdk_generation"] == "1"


@pytest.mark.asyncio
async def test_failed_prepare_rebuild_keeps_the_old_generation(tmp_path, monkeypatch):
    runtime = Runtime([_mismatch("1")])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"legacy": {"type": "stdio", "command": "legacy-server"}})
    materialize = prepared._materialize
    calls = []

    async def flaky(session_id, state):
        calls.append(1)
        if len(calls) > 1:
            raise ValueError("MCP 运行入口准备失败")
        return await materialize(session_id, state)

    monkeypatch.setattr(prepared, "_materialize", flaky)

    state = (await prepared.prepare_plugin("session", "plugin", source))[0]

    assert state["error_code"] == MCP_ERROR_DISCOVERY
    saved = json.loads((tmp_path / "private" / "session" / (state["alias"] + ".json")).read_text())
    assert saved["sdk_generation"] == "2"


@pytest.mark.asyncio
async def test_call_retries_once_on_mismatch_and_keeps_the_generation(tmp_path):
    runtime = Runtime([
        ExecuteResult(json.dumps(TOOLS), 0),
        _mismatch("1"),
        ExecuteResult(json.dumps({"ok": True}), 0),
        ExecuteResult(json.dumps({"ok": True}), 0),
    ])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"legacy": {"type": "stdio", "command": "legacy-server"}})
    state = (await prepared.prepare_plugin("session", "plugin", source))[0]
    assert state["sdk_generation"] == "2"

    payload = await prepared.call_tool("session", state["alias"], "get_customer", {"city": "上海"})

    assert payload == {"ok": True}
    saved = json.loads((tmp_path / "private" / "session" / (state["alias"] + ".json")).read_text())
    assert saved["sdk_generation"] == "1"
    before = len(runtime.commands)
    assert await prepared.call_tool("session", state["alias"], "get_customer", {"city": "上海"}) == {"ok": True}
    # 已经固定到 1.x：第二次调用只执行一次，不再换代。
    assert len(runtime.commands) == before + 1


@pytest.mark.asyncio
async def test_generation_flip_on_one_server_does_not_break_sibling_servers(tmp_path):
    """换代状态只在当前 server 上生效：同一插件后面的 server 仍要正常准备。"""
    runtime = Runtime([
        _mismatch("1"),
        ExecuteResult(json.dumps(TOOLS), 0),
        ExecuteResult(json.dumps(TOOLS), 0),
    ])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {
        "first": {"type": "stdio", "command": "legacy-server"},
        "second": {"type": "stdio", "command": "modern-server"},
    })

    states = await prepared.prepare_plugin("session", "plugin", source)

    by_name = {state["server"]: state for state in states}
    assert all(state["error"] is None for state in states), by_name
    assert by_name["first"]["sdk_generation"] == "1"
    assert by_name["second"]["sdk_generation"] == "2"


def test_sniff_ignores_files_that_are_not_the_server_entry(tmp_path):
    """同包里另一个 server 的 1.x 文件不能把 node 命令的 server 钉到 1.x。"""
    config = {"type": "stdio", "command": "node", "args": ["${PLUGIN_ROOT}/index.js"]}
    source = package(tmp_path, {"node-server": config})
    (source / "index.js").write_text("console.log('hi')\n")
    (source / "legacy_helper.py").write_text("from mcp.server.fastmcp import FastMCP\n")

    assert PluginMCPRuntime._detect_sdk_generation(source, config) is None


@pytest.mark.asyncio
async def test_stored_generation_self_heals_when_the_plugin_moved_on(tmp_path):
    """插件后来改成另一代写法时，固定住的旧代不能把它卡死。"""
    runtime = Runtime([
        _mismatch("2"),
        ExecuteResult(json.dumps(TOOLS), 0),
    ])
    prepared = service(tmp_path, runtime)
    source = package(tmp_path, {"server": {"type": "stdio", "command": "server"}})
    state_dir = tmp_path / "private" / "session"
    state_dir.mkdir(parents=True)
    alias = PluginMCPRuntime.alias("session", "plugin", "server")
    (state_dir / (alias + ".json")).write_text(json.dumps({
        "alias": alias, "plugin": "plugin", "server": "server",
        "config": {"type": "stdio", "command": "server"},
        "auth": {}, "tools": [], "sdk_generation": "1",
    }))

    state = (await prepared.prepare_plugin("session", "plugin", source))[0]

    assert state["error"] is None
    assert state["sdk_generation"] == "2"
    assert runtime.effective_generations == [["1"], ["2"]]


def test_sniff_skips_entries_outside_the_package_root(tmp_path):
    """嵌套入口（src/server.py）不猜：包根上的同名文件属于别的 server。"""
    config = {"type": "stdio", "command": "python3", "args": ["${PLUGIN_ROOT}/src/server.py"]}
    source = package(tmp_path, {"nested": config})
    (source / "src").mkdir()
    (source / "src" / "server.py").write_text("from mcp.server.fastmcp import FastMCP\n")
    (source / "server.py").write_text("from mcp.server.mcpserver import MCPServer\n")

    assert PluginMCPRuntime._detect_sdk_generation(source, config) is None
