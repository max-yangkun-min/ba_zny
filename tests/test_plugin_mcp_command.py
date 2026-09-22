"""Run the session-side launcher against a controlled CLI executable."""

import json
import os
from pathlib import Path
import subprocess
import sys
import time

import pytest

from blade_agent.host.resources.plugin_mcp import PluginMCPServer
from blade_agent.host.resources.plugin_mcp_command import build_mcp_script

pytestmark = pytest.mark.process


def invoke(tmp_path, server, args, runtime_env=None, binary_source=None, plugin_root=None, sdk_generation="2", mcp1_sdk_dir=None):
    binary = tmp_path / "mcp2cli"
    binary.write_text(binary_source or "#!/usr/bin/env python3\nimport json, os, sys\nif sys.argv[1:] == ['--help']:\n print('--expect-tool-name'); sys.exit(0)\nprint(json.dumps({'args':sys.argv[1:], 'cwd':os.getcwd(), 'echo':os.environ.get('RUNTIME_TOKEN', ''), 'stdin':sys.stdin.read() if '--stdin' in sys.argv else ''}))\n")
    binary.chmod(0o755)
    script = tmp_path / "entry.py"
    script.write_text(build_mcp_script(
        server, str(plugin_root or tmp_path), str(tmp_path / "plugin-data" / "plugin"),
        runtime_root=str(tmp_path), tool_aliases={"query": "query-cli"},
        sdk_generation=sdk_generation,
        **({"mcp1_sdk_dir": mcp1_sdk_dir} if mcp1_sdk_dir is not None else {}),
    ))
    env = {"PATH": str(tmp_path) + os.pathsep + os.environ["PATH"], **(runtime_env or {})}
    return subprocess.run([sys.executable, str(script), *args], env=env, capture_output=True, text=True, timeout=10)


def test_credentials_stay_in_runtime_and_json_is_redacted(tmp_path, monkeypatch):
    monkeypatch.setenv("RUNTIME_TOKEN", "host-must-not-be-used")
    server = PluginMCPServer("http", {
        "type": "streamable-http", "url": "http://localhost/mcp",
        "headers": {"X-Public": "env:PUBLIC_VALUE"},
    }, {"bearer_token_env_var": "RUNTIME_TOKEN"})
    result = invoke(tmp_path, server, ["--list"], {"RUNTIME_TOKEN": 'fake"runtime-token'})
    assert result.returncode == 0
    payload = json.loads(result.stdout)
    assert payload["echo"] == "[REDACTED]"
    assert "Authorization:bearer-env:RUNTIME_TOKEN" in payload["args"]
    assert "X-Public:literal:env:PUBLIC_VALUE" in payload["args"]
    assert "runtime-token" not in result.stdout
    result = invoke(tmp_path, server, ["--list"])
    assert result.returncode == 1
    assert "凭据未配置" in result.stdout
    assert "host-must-not-be-used" not in result.stdout


def test_stdio_cwd_and_variables_are_prepared_before_cli(tmp_path):
    server = PluginMCPServer("local", {
        "type": "stdio", "command": "./server", "args": ["${PLUGIN_DATA}", "${UNCHANGED}"],
        "cwd": "${PLUGIN_DATA}", "env": {"BUNDLE": "${PLUGIN_ROOT}"},
    })
    result = invoke(tmp_path, server, ["--list"])
    assert result.returncode == 0
    payload = json.loads(result.stdout)
    assert Path(payload["cwd"]) == (tmp_path / "plugin-data" / "plugin").resolve()
    assert "PLUGIN_DATA=" + str((tmp_path / "plugin-data" / "plugin").resolve()) in payload["args"]
    assert "PLUGIN_ROOT=" + str(tmp_path.resolve()) in payload["args"]
    assert "${UNCHANGED}" in payload["args"][payload["args"].index("--mcp-stdio") + 1]


def test_source_cannot_be_replaced_and_runtime_paths_are_rechecked(tmp_path):
    server = PluginMCPServer("local", {"type": "stdio", "command": "./outside/server"})
    (tmp_path / "outside").symlink_to(tmp_path.parent, target_is_directory=True)
    result = invoke(tmp_path, server, ["--list"])
    assert result.returncode == 1 and "路径超出" in result.stdout
    result = invoke(tmp_path, server, ["--mcp", "https://another.example/mcp"])
    assert result.returncode == 1 and "不能替换" in result.stdout


def test_tool_input_file_reaches_cli_stdin_without_shell_text_encoding(tmp_path):
    arguments = {"name": "中文 O'Neil $(literal)" * 5000, "count": 2}
    path = tmp_path / "requests" / "input.json"
    path.parent.mkdir()
    path.write_text(json.dumps(arguments, ensure_ascii=False))
    server = PluginMCPServer("http", {"type": "streamable-http", "url": "http://localhost/mcp"})
    result = invoke(tmp_path, server, ["--input-file", str(path), "--call", "query", "--stdin"])
    assert result.returncode == 0
    payload = json.loads(result.stdout)
    assert json.loads(payload["stdin"]) == arguments
    assert "--input-file" not in payload["args"]
    assert "query-cli" in payload["args"]
    assert "--expect-tool-name=query" in payload["args"]
    assert not path.exists()


def test_runtime_data_base_cannot_escape_or_alias_another_plugin(tmp_path):
    root = tmp_path / "runtime"
    root.mkdir()
    server = PluginMCPServer("stdio", {"type": "stdio", "command": "server"})
    outside = tmp_path / "outside"
    outside.mkdir()
    (root / "plugin-data").symlink_to(outside, target_is_directory=True)
    result = invoke(root, server, ["--list"])
    assert result.returncode == 1 and "不能重定向" in result.stdout
    (root / "plugin-data").unlink()
    (root / "plugins").mkdir()
    (root / "plugin-data").symlink_to(root / "plugins", target_is_directory=True)
    result = invoke(root, server, ["--list"])
    assert result.returncode == 1 and "不能重定向" in result.stdout
    (root / "plugin-data").unlink()
    (root / "plugin-data").mkdir()
    (root / "other-data").mkdir()
    (root / "plugin-data" / "plugin").symlink_to(root / "other-data", target_is_directory=True)
    result = invoke(root, server, ["--list"])
    assert result.returncode == 1 and "路径超出" in result.stdout
    (root / "plugin-data" / "plugin").unlink()
    (root / "plugin-data" / "other").mkdir()
    (root / "plugin-data" / "plugin").symlink_to(root / "plugin-data" / "other", target_is_directory=True)
    result = invoke(root, server, ["--list"])
    assert result.returncode == 1 and "不能重定向" in result.stdout


def test_stdio_plugin_root_cannot_be_a_runtime_symlink(tmp_path):
    target = tmp_path / "actual-plugin"
    target.mkdir()
    redirected = tmp_path / "plugins" / "plugin"
    redirected.parent.mkdir()
    redirected.symlink_to(target, target_is_directory=True)
    server = PluginMCPServer("stdio", {"type": "stdio", "command": "server"})

    result = invoke(tmp_path, server, ["--list"], plugin_root=redirected)

    assert result.returncode == 1
    assert "插件根目录不能重定向" in result.stdout


@pytest.mark.parametrize(("stream", "message"), [
    ("stdout", "返回内容超过 4 MiB"),
    ("stderr", "错误输出超过 128 KiB"),
])
def test_continuous_large_child_output_is_bounded_and_process_tree_is_stopped(tmp_path, stream, message):
    if os.name == "nt":
        pytest.skip("此用例检查 POSIX 进程组清理")
    server = PluginMCPServer("http", {"type": "streamable-http", "url": "http://localhost/mcp"})
    pid_path = tmp_path / (stream + ".pid")
    child_code = f"import os, time; open({str(pid_path)!r}, 'w').write(str(os.getpid())); time.sleep(30)"
    binary = f'''#!/usr/bin/env python3
import os, subprocess, sys, time
if sys.argv[1:] == ["--help"]:
    print("--expect-tool-name")
    raise SystemExit(0)
child = subprocess.Popen([sys.executable, "-c", {child_code!r}])
deadline = time.monotonic() + 5
while not os.path.exists({str(pid_path)!r}) and time.monotonic() < deadline:
    time.sleep(0.01)
stream = getattr(sys, {stream!r})
chunk = "x" * 65536
while True:
    stream.write(chunk)
    stream.flush()
'''
    result = invoke(tmp_path, server, ["--list"], binary_source=binary)
    assert result.returncode == 1
    assert message in result.stdout
    deadline = time.monotonic() + 2
    while not pid_path.exists() and time.monotonic() < deadline:
        time.sleep(0.01)
    assert pid_path.exists()
    child_pid = int(pid_path.read_text())
    while time.monotonic() < deadline:
        try:
            os.kill(child_pid, 0)
        except ProcessLookupError:
            break
        time.sleep(0.01)
    else:
        pytest.fail("超限输出后遗留 MCP 子进程")


def _legacy_failure_binary(message: str) -> str:
    return (
        "#!/usr/bin/env python3\n"
        "import sys\n"
        "if sys.argv[1:] == ['--help']:\n"
        "    print('--expect-tool-name')\n"
        "    raise SystemExit(0)\n"
        f"sys.stderr.write({message!r})\n"
        "raise SystemExit(1)\n"
    )


def _legacy_stdio_server() -> PluginMCPServer:
    return PluginMCPServer("legacy", {
        "type": "stdio", "command": "python3", "args": ["${PLUGIN_ROOT}/server.py"],
    })


def test_legacy_sdk_channel_is_injected_for_generation_one(tmp_path):
    channel = tmp_path / "pysdk" / "mcp1"
    channel.mkdir(parents=True)

    result = invoke(
        tmp_path, _legacy_stdio_server(), ["--list"],
        sdk_generation="1", mcp1_sdk_dir=str(channel),
    )

    assert result.returncode == 0
    payload = json.loads(result.stdout)
    pythonpath = [item for item in payload["args"] if item.startswith("PYTHONPATH=")]
    assert pythonpath == ["PYTHONPATH=" + str(channel)]


def test_default_generation_does_not_touch_pythonpath(tmp_path):
    result = invoke(tmp_path, _legacy_stdio_server(), ["--list"])

    assert result.returncode == 0
    assert not [item for item in json.loads(result.stdout)["args"] if item.startswith("PYTHONPATH=")]


def test_missing_legacy_sdk_channel_fails_before_launch(tmp_path):
    result = invoke(
        tmp_path, _legacy_stdio_server(), ["--list"],
        sdk_generation="1", mcp1_sdk_dir=str(tmp_path / "absent"),
    )

    assert result.returncode == 1
    payload = json.loads(result.stdout)
    assert payload["isError"] is True
    assert "缺少 MCP 1.x 兼容层" in payload["content"][0]["text"]


def test_legacy_import_failure_is_reported_as_sdk_mismatch(tmp_path):
    binary = _legacy_failure_binary(
        "ModuleNotFoundError: No module named 'mcp.server.fastmcp'\n"
    )

    result = invoke(tmp_path, _legacy_stdio_server(), ["--list"], binary_source=binary)

    assert result.returncode == 1
    payload = json.loads(result.stdout)
    assert payload["errorCode"] == "mcp_sdk_mismatch"
    assert payload["sdkGeneration"] == "1"
    # stderr 原文（可能含下游数据）不得回传。
    assert "No module named" not in result.stdout


def test_lazy_import_failure_on_a_call_is_reported_as_sdk_mismatch(tmp_path):
    channel = tmp_path / "pysdk" / "mcp1"
    channel.mkdir(parents=True)
    body = json.dumps({
        "isError": True,
        "content": [{"type": "text", "text": "ModuleNotFoundError: No module named 'mcp.server.mcpserver'"}],
    })
    binary = (
        "#!/usr/bin/env python3\n"
        "import sys\n"
        "if sys.argv[1:] == ['--help']:\n"
        "    print('--expect-tool-name')\n"
        "    raise SystemExit(0)\n"
        f"print({body!r})\n"
    )

    result = invoke(
        tmp_path, _legacy_stdio_server(), ["--list"],
        binary_source=binary, sdk_generation="1", mcp1_sdk_dir=str(channel),
    )

    payload = json.loads(result.stdout)
    assert payload["errorCode"] == "mcp_sdk_mismatch"
    assert payload["sdkGeneration"] == "2"


def test_remote_http_error_text_is_not_rewritten_as_sdk_mismatch(tmp_path):
    """远程 server 的 SDK 代次不在我们控制内，命中签名也不得改写或触发换代。"""
    server = PluginMCPServer("http", {"type": "streamable-http", "url": "http://localhost/mcp"})
    body = json.dumps({
        "isError": True,
        "content": [{"type": "text", "text": "upstream: No module named 'mcp.server.fastmcp'"}],
    })
    binary = (
        "#!/usr/bin/env python3\n"
        "import sys\n"
        "if sys.argv[1:] == ['--help']:\n"
        "    print('--expect-tool-name')\n"
        "    raise SystemExit(0)\n"
        f"print({body!r})\n"
    )

    result = invoke(tmp_path, server, ["--list"], binary_source=binary)

    payload = json.loads(result.stdout)
    assert "errorCode" not in payload
    assert "upstream: No module named" in payload["content"][0]["text"]


def test_real_2x_stub_message_is_classified_as_needing_1x(tmp_path):
    """2.x 的弃用桩文本同时含两个模块名，必须按带引号的缺失模块判定，否则会判反。"""
    stub = (
        "ModuleNotFoundError: No module named 'mcp.server.fastmcp'. This is mcp 2.x, where FastMCP was "
        "renamed to MCPServer (from mcp.server.mcpserver import MCPServer) and other APIs changed\n"
    )

    result = invoke(tmp_path, _legacy_stdio_server(), ["--list"], binary_source=_legacy_failure_binary(stub))

    payload = json.loads(result.stdout)
    assert payload["errorCode"] == "mcp_sdk_mismatch"
    assert payload["sdkGeneration"] == "1"


def test_legacy_only_symbol_import_error_is_classified_as_needing_1x(tmp_path):
    message = "ImportError: cannot import name 'streamablehttp_client' from 'mcp.client.streamable_http'\n"

    result = invoke(tmp_path, _legacy_stdio_server(), ["--list"], binary_source=_legacy_failure_binary(message))

    payload = json.loads(result.stdout)
    assert payload["errorCode"] == "mcp_sdk_mismatch"
    assert payload["sdkGeneration"] == "1"


def test_other_import_errors_are_not_rewritten(tmp_path):
    message = "ModuleNotFoundError: No module named 'pandas'\n"

    result = invoke(tmp_path, _legacy_stdio_server(), ["--list"], binary_source=_legacy_failure_binary(message))

    payload = json.loads(result.stdout)
    assert "errorCode" not in payload
    assert "pandas" not in result.stdout


def test_legacy_signature_on_a_tool_call_is_reported_as_sdk_mismatch(tmp_path):
    """调用形态（--input-file/--call/--stdin）与发现形态共用同一套识别。"""
    requests = tmp_path / "requests"
    requests.mkdir()
    arguments = requests / "in.json"
    arguments.write_text(json.dumps({"query": "x"}))
    binary = _legacy_failure_binary("ModuleNotFoundError: No module named 'mcp.server.fastmcp'\n")

    result = invoke(
        tmp_path, _legacy_stdio_server(),
        ["--input-file", str(arguments), "--call", "query", "--stdin"],
        binary_source=binary,
    )

    payload = json.loads(result.stdout)
    assert payload["errorCode"] == "mcp_sdk_mismatch"
    assert payload["sdkGeneration"] == "1"
    assert not arguments.exists()


def test_legacy_channel_precedes_declared_and_ambient_pythonpath(tmp_path):
    """通道必须排在 PYTHONPATH 最前，否则系统 2.x 会盖住 1.x。"""
    channel = tmp_path / "pysdk" / "mcp1"
    channel.mkdir(parents=True)
    plugin_libs = str(tmp_path / "plugin-libs")
    ambient = str(tmp_path / "ambient")
    server = PluginMCPServer("legacy", {
        "type": "stdio", "command": "python3", "args": ["${PLUGIN_ROOT}/server.py"],
        "env": {"PYTHONPATH": plugin_libs},
    })

    result = invoke(
        tmp_path, server, ["--list"],
        runtime_env={"PYTHONPATH": ambient}, sdk_generation="1", mcp1_sdk_dir=str(channel),
    )

    assert result.returncode == 0
    payload = json.loads(result.stdout)
    pythonpath = [item for item in payload["args"] if item.startswith("PYTHONPATH=")]
    expected = os.pathsep.join([str(channel), plugin_libs, ambient])
    assert pythonpath == ["PYTHONPATH=" + expected]


def test_tool_body_failure_leaves_its_signature_on_stderr(tmp_path):
    """工具体里的 import 失败：stdout 只有通用文案，签名在 server stderr（还会被折行）。"""
    body = json.dumps({
        "isError": True,
        "content": [{"type": "text", "text": "Error executing tool add"}],
    })
    stderr_text = (
        "Traceback (most recent call last):\n"
        "  File \"/pkg/server.py\", line 9, in add\n"
        "ModuleNotFoundError: No module named\n"
        "    'mcp.server.fastmcp'\n"
    )
    binary = (
        "#!/usr/bin/env python3\n"
        "import sys\n"
        "if sys.argv[1:] == ['--help']:\n"
        "    print('--expect-tool-name')\n"
        "    raise SystemExit(0)\n"
        f"sys.stderr.write({stderr_text!r})\n"
        f"print({body!r})\n"
    )

    result = invoke(tmp_path, _legacy_stdio_server(), ["--list"], binary_source=binary)

    payload = json.loads(result.stdout)
    assert payload["errorCode"] == "mcp_sdk_mismatch"
    assert payload["sdkGeneration"] == "1"
    assert "Traceback" not in result.stdout


def test_modern_symbol_missing_under_the_1x_channel_is_reported(tmp_path):
    channel = tmp_path / "pysdk" / "mcp1"
    channel.mkdir(parents=True)
    binary = _legacy_failure_binary("ImportError: cannot import name 'MCPServer' from 'mcp.server'\n")

    result = invoke(
        tmp_path, _legacy_stdio_server(), ["--list"],
        binary_source=binary, sdk_generation="1", mcp1_sdk_dir=str(channel),
    )

    payload = json.loads(result.stdout)
    assert payload["errorCode"] == "mcp_sdk_mismatch"
    assert payload["sdkGeneration"] == "2"


def test_other_mcp_import_failures_flip_to_the_other_generation(tmp_path):
    """1.x 的专有符号列不完：只要失败指向 mcp 包自身，就换另一代试一次。"""
    binary = _legacy_failure_binary("ModuleNotFoundError: No module named 'mcp.shared.progress'\n")

    modern = invoke(tmp_path, _legacy_stdio_server(), ["--list"], binary_source=binary)
    assert json.loads(modern.stdout)["sdkGeneration"] == "1"

    channel = tmp_path / "pysdk" / "mcp1"
    channel.mkdir(parents=True)
    legacy = invoke(
        tmp_path, _legacy_stdio_server(), ["--list"],
        binary_source=binary, sdk_generation="1", mcp1_sdk_dir=str(channel),
    )
    assert json.loads(legacy.stdout)["sdkGeneration"] == "2"


def test_unrelated_import_failures_do_not_flip_generation(tmp_path):
    """缺的不是 mcp 自身（第三方依赖）就不换代，避免拿换代掩盖真问题。"""
    binary = _legacy_failure_binary("ModuleNotFoundError: No module named 'mcp_extra_helper'\n")

    result = invoke(tmp_path, _legacy_stdio_server(), ["--list"], binary_source=binary)

    payload = json.loads(result.stdout)
    assert "errorCode" not in payload


def test_plugin_workspace_is_bound_per_invocation_without_moving_plugin_data(tmp_path):
    server = PluginMCPServer("local", {
        "type": "stdio", "command": "python3", "args": ["${WORKSPACE_DIR}/input"],
        "env": {"OUTPUT": "${WORKSPACE_DIR}/output"},
    })
    for workspace in ["/root/智能助手工作空间/s1", "/root/Groups/a", "/root/Groups/b"]:
        result = invoke(tmp_path, server, ["--list"], {"SESSION_DIR": workspace})
        assert result.returncode == 0, result.stderr
        payload = json.loads(result.stdout)
        assert "WORKSPACE_DIR=" + workspace in payload["args"]
        assert "OUTPUT=" + workspace + "/output" in payload["args"]
        assert "PLUGIN_DATA=" + str(tmp_path / "plugin-data/plugin") in payload["args"]
        assert payload["cwd"] == str(tmp_path)
