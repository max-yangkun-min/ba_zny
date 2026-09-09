"""Build a non-secret mcp2cli entry script for the session execution environment."""

from __future__ import annotations

import json

from .plugin_mcp import PluginMCPServer

# This runs inside the session runtime, never in the Host process. Keeping the
# source as data also works when the Host package is compiled to native modules.
_SCRIPT = r'''
import json
import os
from pathlib import Path
import re
import shlex
import signal
import subprocess
import sys
import threading
import time

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")
descriptor = json.loads(DESCRIPTOR_JSON)
secrets = []
child = None
output_path = None


def emit(text):
    if output_path is None:
        print(text)
        return
    data = text.encode("utf-8")
    oversized = len(data) > 4 * 1024 * 1024
    if oversized:
        data = json.dumps({"isError": True, "content": [{"type": "text", "text": "MCP 返回内容超过 4 MiB 上限"}]}, ensure_ascii=False).encode("utf-8")
    try:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_bytes(data)
    except OSError:
        print(json.dumps({"isError": True, "content": [{"type": "text", "text": "MCP 结果文件不可写"}]}, ensure_ascii=False))
        raise SystemExit(1)
    print(json.dumps({"bytes": len(data)}))
    if oversized:
        raise SystemExit(1)


def fail(message, error_code=None):
    payload = {"isError": True, "content": [{"type": "text", "text": message}]}
    if error_code is not None:
        payload["errorCode"] = error_code
    emit(json.dumps(payload, ensure_ascii=False))
    raise SystemExit(1)


def confined(root, path):
    resolved = Path(path).resolve()
    try:
        resolved.relative_to(root)
    except ValueError:
        fail("MCP 路径超出插件目录或数据目录")
    return resolved


def secret(name):
    value = os.environ.get(name)
    if not value:
        fail("MCP 凭据未配置：" + name)
    if any(ord(c) < 32 or ord(c) == 127 for c in value):
        fail("MCP 凭据格式无效：" + name)
    secrets.append(value)
    return value


def cleanup(signum=None, frame=None):
    if child is not None and child.poll() is None:
        try:
            # Let the MCP SDK close its stdio server before a process-tree kill.
            if os.name == "nt":
                child.send_signal(signal.CTRL_BREAK_EVENT)
            else:
                os.killpg(child.pid, signal.SIGINT)
            child.wait(timeout=5)
        except (subprocess.TimeoutExpired, OSError):
            if child.poll() is None:
                if os.name == "nt":
                    try:
                        subprocess.run(["taskkill", "/PID", str(child.pid), "/T", "/F"],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                       timeout=3, check=False)
                    except (OSError, subprocess.TimeoutExpired):
                        child.kill()
                else:
                    try:
                        os.killpg(child.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            child.kill()
    if signum is not None:
        raise SystemExit(128 + signum)


def redact(value):
    for token in sorted(secrets, key=len, reverse=True):
        value = value.replace(token, "[REDACTED]")
    return value


def communicate_bounded(timeout, input_data=None):
    """Read child pipes concurrently without retaining an unbounded response."""
    stdout = bytearray()
    stderr = bytearray()
    overflow = []
    exceeded = threading.Event()

    def drain(stream, limit, target, name):
        try:
            while True:
                remaining = limit - len(target)
                # read1 returns available bytes rather than waiting to fill the
                # whole buffer, so a continuously writing server is stopped as
                # soon as it crosses the configured limit.
                chunk = stream.read1(min(64 * 1024, remaining + 1))
                if not chunk:
                    return
                target.extend(chunk[:remaining])
                if len(chunk) > remaining:
                    overflow.append(name)
                    exceeded.set()
                    return
        except OSError:
            return

    readers = [
        threading.Thread(target=drain, args=(child.stdout, 4 * 1024 * 1024, stdout, "stdout"), daemon=True),
        threading.Thread(target=drain, args=(child.stderr, 128 * 1024, stderr, "stderr"), daemon=True),
    ]
    for reader in readers:
        reader.start()

    def write_stdin():
        if input_data is None:
            return
        try:
            child.stdin.write(input_data)
            child.stdin.close()
        except (BrokenPipeError, OSError):
            pass

    writer = threading.Thread(target=write_stdin, daemon=True)
    writer.start()
    deadline = time.monotonic() + timeout
    reason = None
    while child.poll() is None or any(reader.is_alive() for reader in readers):
        if exceeded.is_set():
            cleanup()
            reason = overflow[0] + "-limit"
            break
        if time.monotonic() >= deadline:
            cleanup()
            reason = "timeout"
            break
        time.sleep(0.01)
    for reader in readers:
        reader.join(timeout=1)
    writer.join(timeout=1)
    return bytes(stdout), bytes(stderr), reason


def main():
    global child, output_path
    args = sys.argv[1:]
    input_path = None
    input_data = None
    expected_tool = None
    seen = set()
    while args and args[0] in {"--input-file", "--output-file"}:
        option = args[0]
        if len(args) < 3 or option in seen:
            fail("MCP 文件参数无效")
        seen.add(option)
        entry_root = Path(__file__).resolve().parent
        io_root = confined(entry_root, entry_root / "requests")
        value = confined(io_root, args[1])
        if option == "--input-file":
            input_path = value
        else:
            output_path = value
        args = args[2:]
    if input_path is not None:
        input_data = input_path.read_bytes()
        input_path.unlink(missing_ok=True)
        if not isinstance(json.loads(input_data), dict):
            fail("MCP 工具参数必须是 JSON 对象")
        if len(args) < 3 or args[0] != "--call" or "--stdin" not in args[2:]:
            fail("MCP 工具调用入口无效")
    if not args:
        args = ["--help"]
    if args[0] in {"--list", "--help"} and descriptor.get("model_tools") is not None:
        emit(json.dumps(descriptor["model_tools"], ensure_ascii=False))
        return
    if args[0] == "--discover":
        args[0] = "--list"
    if args[0] == "--call":
        if len(args) < 2:
            fail("MCP 工具名称缺失")
        expected_tool = args[1]
        alias = descriptor["tool_aliases"].get(expected_tool)
        if alias is None:
            fail("MCP 工具尚未发现，请重新准备插件后重试")
        args = [alias, *args[2:]]
    elif not args[0].startswith("-"):
        fail("MCP 调用请使用 --call 和原工具名称")
    # Source options are owned by this saved server descriptor, not the caller.
    forbidden = {"--mcp", "--mcp-stdio", "--spec", "--graphql", "--transport", "--auth-header", "--env", "--root", "--session", "--session-start", "--cache-key"}
    if args[0].startswith("-") and any(arg.split("=", 1)[0] in forbidden or arg.startswith("--oauth") for arg in args):
        fail("MCP 调用不能替换原 server 配置")
    if args[0].startswith("@") or (args[0].startswith("-") and args[0] not in {"--list", "--help", "--read-resource"}):
        fail("MCP 调用入口无效")
    config = descriptor["config"]
    auth = descriptor["auth"]
    command = ["mcp2cli", "--json", "--cache-ttl", "0"]
    if config["type"] == "stdio":
        runtime_root = Path(descriptor["runtime_root"]).resolve(strict=True)
        configured_root = Path(descriptor["plugin_root"])
        if configured_root.is_symlink():
            fail("MCP 插件根目录不能重定向")
        root = confined(runtime_root, configured_root)
        if root != configured_root:
            fail("MCP 插件根目录不能重定向")
        data_path = Path(descriptor["plugin_data"])
        data_base = runtime_root / "plugin-data"
        if data_path.parent.resolve() != data_base:
            fail("MCP 数据根目录不能重定向")
        data = confined(data_base, data_path)
        if data != data_base / data_path.name:
            fail("MCP 专属数据目录不能重定向到其他目录")
        data.mkdir(parents=True, exist_ok=True)
        data = data.resolve(strict=True)
        values = {"PLUGIN_ROOT": str(root), "PLUGIN_DATA": str(data)}

        def expand(value):
            return re.sub(r"\$\{(PLUGIN_ROOT|PLUGIN_DATA)\}", lambda match: values[match[1]], value)

        executable = config["command"]
        if executable.startswith("./"):
            executable = str(confined(root, root / executable))
        cwd = config.get("cwd", "${PLUGIN_ROOT}")
        expanded = expand(cwd)
        if cwd == "${PLUGIN_DATA}" or cwd.startswith("${PLUGIN_DATA}/"):
            cwd = confined(data, expanded)
        else:
            cwd = confined(root, root / expanded)
        os.chdir(cwd)
        server_command = [executable, *(expand(value) for value in config.get("args", []))]
        command += ["--mcp-stdio", shlex.join(server_command)]
        normalize = str.upper if os.name == "nt" else lambda key: key
        if any(normalize(key) in values for key in config.get("env", {})):
            fail("PLUGIN_ROOT 和 PLUGIN_DATA 由运行时提供")
        env = {normalize(key): expand(value) for key, value in config.get("env", {}).items()}
        env.update(values)
        for key, value in env.items():
            command += ["--env", key + "=" + value]
    else:
        command += ["--mcp", config["url"], "--transport", "streamable"]
        for name, value in config.get("headers", {}).items():
            command += ["--auth-header", name + ":literal:" + value]
        if auth.get("bearer_token_env_var"):
            name = auth["bearer_token_env_var"]
            secret(name)
            command += ["--auth-header", "Authorization:bearer-env:" + name]
        for header, name in auth.get("env_http_headers", {}).items():
            secret(name)
            command += ["--auth-header", header + ":env:" + name]
    if expected_tool is not None:
        command += ["--expect-tool-name=" + expected_tool]
    # Tool JSON input stays on stdin. Credentials stay in the runtime environment.
    signal.signal(signal.SIGTERM, cleanup)
    signal.signal(signal.SIGINT, cleanup)
    if os.name == "nt":
        signal.signal(signal.SIGBREAK, cleanup)
    process_options = ({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
                       if os.name == "nt" else {"start_new_session": True})
    # UTF-8 stdin avoids PowerShell pipes and Windows locale-dependent decoding.
    process_env = ({key.upper(): value for key, value in os.environ.items()}
                   if os.name == "nt" else dict(os.environ))
    process_env["PYTHONIOENCODING"] = "utf-8"
    try:
        child = subprocess.Popen(["mcp2cli", "--help"], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 env=process_env, **process_options)
        help_output, _, reason = communicate_bounded(5)
    except OSError:
        cleanup()
        fail("当前运行环境缺少可用的 MCP 客户端，请更新运行环境")
    if reason or child.returncode or b"--expect-tool-name" not in help_output:
        fail("当前运行环境的 MCP 客户端不支持插件调用，请更新运行环境")
    child = subprocess.Popen(command + args, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             stdin=subprocess.PIPE if input_data is not None else None,
                             env=process_env, **process_options)
    try:
        output, errors, reason = communicate_bounded(60, input_data)
    except OSError:
        cleanup()
        fail("MCP 调用超时")
    if reason == "timeout":
        fail("MCP 调用超时")
    if reason == "stdout-limit":
        fail("MCP 返回内容超过 4 MiB 上限")
    if reason == "stderr-limit":
        fail("MCP 错误输出超过 128 KiB 上限")
    text = output.decode("utf-8", errors="replace")
    try:
        payload = json.loads(text)
        # Redact values before encoding so quotes/newlines cannot corrupt JSON.
        def clean(value):
            if isinstance(value, str):
                return redact(value)
            if isinstance(value, list):
                return [clean(item) for item in value]
            if isinstance(value, dict):
                return {redact(key): clean(item) for key, item in value.items()}
            return value
        emit(json.dumps(clean(payload), ensure_ascii=False))
    except ValueError:
        if child.returncode:
            # CLI stderr can include response headers and protocol payloads.
            stderr_text = errors.decode("utf-8", errors="replace")
            # The pinned client exits before tools/call when the CLI alias now
            # resolves to a different wire name than --expect-tool-name.
            if "alias changed" in stderr_text:
                fail("MCP 工具清单已变化，请重新准备插件后重试", "mcp_tool_alias_drift")
            if re.search(r"\b(?:401 Unauthorized|403 Forbidden)\b", stderr_text):
                fail("下游 MCP 认证失败；请检查会话环境中的凭据")
            fail("MCP server 调用失败；请检查服务状态和凭据")
        emit(redact(text))
    raise SystemExit(child.returncode)


try:
    main()
except (OSError, ValueError):
    cleanup()
    fail("MCP 配置或执行环境不可用")
'''


def build_mcp_script(server: PluginMCPServer, plugin_root: str, plugin_data: str, *, runtime_root: str, tool_aliases: dict[str, str] | None = None, model_tools: list[dict] | None = None) -> str:
    descriptor = json.dumps({
        "config": server.config,
        "auth": server.auth,
        "plugin_root": plugin_root,
        "plugin_data": plugin_data,
        "runtime_root": runtime_root,
        "tool_aliases": tool_aliases or {},
        "model_tools": model_tools,
    }, ensure_ascii=False)
    return _SCRIPT.replace("DESCRIPTOR_JSON", repr(descriptor), 1)
