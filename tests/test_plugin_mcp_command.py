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


def invoke(tmp_path, server, args, runtime_env=None, binary_source=None, plugin_root=None):
    binary = tmp_path / "mcp2cli"
    binary.write_text(binary_source or "#!/usr/bin/env python3\nimport json, os, sys\nif sys.argv[1:] == ['--help']:\n print('--expect-tool-name'); sys.exit(0)\nprint(json.dumps({'args':sys.argv[1:], 'cwd':os.getcwd(), 'echo':os.environ.get('RUNTIME_TOKEN', ''), 'stdin':sys.stdin.read() if '--stdin' in sys.argv else ''}))\n")
    binary.chmod(0o755)
    script = tmp_path / "entry.py"
    script.write_text(build_mcp_script(server, str(plugin_root or tmp_path), str(tmp_path / "plugin-data" / "plugin"), runtime_root=str(tmp_path), tool_aliases={"query": "query-cli"}))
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
