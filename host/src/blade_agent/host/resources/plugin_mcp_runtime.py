"""Session-bound MCP execution and durable, non-secret server descriptors."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import shlex
import uuid
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

from blade_agent.core.protocols.execution import ExecuteResult

from .._async_io import run_async_cancellation_safe, run_sync_cancellation_safe
from ..sandbox.daemon_provider import DaemonSandboxProvider
from .fetch import read_manifest_bytes
from .plugin_mcp import PluginMCPConfig, PluginMCPServer, load_plugin_mcp
from .plugin_mcp_command import build_mcp_script
from .mcp_visibility import tool_visible_to

PLUGIN_MCP_UNSUPPORTED_RUNTIME = "plugin_mcp_unsupported_runtime"

# Stable, non-secret failure identities consumed by the session plugin status
# and by the later prompt projector.  The human text remains deliberately
# short and redacted; callers must branch on ``error_code`` instead.
MCP_ERROR_MISSING_CREDENTIALS = "mcp_missing_credentials"
MCP_ERROR_AUTHENTICATION = "mcp_authentication_failed"
MCP_ERROR_UNREACHABLE = "mcp_unreachable"
MCP_ERROR_MALFORMED = "mcp_malformed_response"
MCP_ERROR_TIMEOUT = "mcp_timeout"
MCP_ERROR_CANCELLED = "mcp_cancelled"
MCP_ERROR_DISCOVERY = "mcp_discovery_failed"
# The saved CLI alias now resolves to a different wire tool; callers must
# refresh the inventory instead of retrying the same command.
MCP_ERROR_ALIAS_DRIFT = "mcp_tool_alias_drift"
# The plugin's server code was written against the other MCP SDK major; retry it
# on the matching interpreter channel instead of asking the author to migrate.
MCP_ERROR_SDK_MISMATCH = "mcp_sdk_mismatch"


class PluginMCPUnsupportedRuntimeError(ValueError):
    """The session runtime is not an allowed plugin MCP execution backend."""

    code = PLUGIN_MCP_UNSUPPORTED_RUNTIME

    def __init__(self) -> None:
        super().__init__(self.code)


class PluginMCPPreparationError(ValueError):
    """A redacted, machine-identifiable discovery/preparation failure."""

    def __init__(self, code: str, message: str, sdk_generation: str | None = None) -> None:
        self.code = code
        # Only set for MCP_ERROR_SDK_MISMATCH: the major the server needs.
        self.sdk_generation = sdk_generation
        super().__init__(message)


def runtime_path(root: str, *parts: str) -> str:
    path_type = PureWindowsPath if PureWindowsPath(root).drive else PurePosixPath
    return str(path_type(root).joinpath(*parts))


def runtime_python(root: str) -> str:
    return "python" if PureWindowsPath(root).drive else "python3"


def runtime_command(root: str, arguments: Sequence[str]) -> str:
    if PureWindowsPath(root).drive:
        if not arguments or arguments[0] != "python":
            raise ValueError("Windows MCP 入口必须使用固定 Python 命令")
        return "python " + " ".join("'" + value.replace("'", "''") + "'" for value in arguments[1:])
    return shlex.join(arguments)


def runtime_python_script(root: str, source: str) -> str:
    if PureWindowsPath(root).drive:
        # Windows PowerShell's native argument passing can strip embedded double
        # quotes. Pass only ASCII/single quotes through -c, decode inside Python.
        source = "exec(bytes.fromhex('" + source.encode("utf-8").hex() + "'))"
    return runtime_command(root, [runtime_python(root), "-c", source])


class PluginMCPRuntime:
    """Selection belongs to the session DB; this retains prepared capabilities."""

    def __init__(
        self,
        *,
        runtime_for: Callable[[str], Any],
        runtime_root: Callable[[str], str],
        state_dir: Callable[[str], Path],
        mutation: Callable[[str, Callable[[], Any]], Any] | None = None,
    ) -> None:
        self._runtime_for = runtime_for
        self._runtime_root = runtime_root
        self._state_dir = state_dir
        self._mutation = mutation or (lambda session_id, operation: operation())
        self._locks: dict[tuple[str, str], asyncio.Lock] = {}

    def _sandbox_runtime(self, session_id: str) -> Any:
        """Return the runtime allowed to execute plugin MCP.

        Plugin MCP is deliberately stricter than the general session runtime:
        a daemon-backed runtime must not even be used to read a persisted
        descriptor.  Checking the provider before touching state also prevents
        daemon workspace paths from escaping through historical cards or
        prompt/discovery callers.
        """
        runtime = self._runtime_for(session_id)
        if runtime is None:
            raise ValueError("会话执行环境不可用")
        if isinstance(runtime, DaemonSandboxProvider):
            raise PluginMCPUnsupportedRuntimeError()
        sandbox = getattr(runtime, "sandbox", None)
        provider = getattr(sandbox, "provider", None)
        if provider is None:
            provider = getattr(runtime, "provider", None)
        if isinstance(provider, DaemonSandboxProvider):
            raise PluginMCPUnsupportedRuntimeError()
        return runtime

    @staticmethod
    def alias(session_id: str, plugin: str, server: str | None) -> str:
        key = json.dumps([session_id, plugin, server], ensure_ascii=False).encode()
        return "mcp-" + hashlib.sha256(key).hexdigest()[:24]

    @staticmethod
    def _revision(plugin: str, server: str | None, tools: list[dict[str, Any]]) -> str:
        """Return a stable capability revision, independent of list ordering."""
        canonical_tools = sorted(
            tools,
            key=lambda tool: (str(tool.get("toolName", "")), str(tool.get("name", ""))),
        )
        payload = json.dumps(
            {"plugin": plugin, "server": server, "tools": canonical_tools},
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        )
        return "sha256:" + hashlib.sha256(payload.encode("utf-8")).hexdigest()

    def snapshot(self, session_id: str) -> list[dict[str, Any]]:
        """Restore discovery data without connecting, executing or changing selection."""
        self._sandbox_runtime(session_id)
        states = []
        for path in sorted(self._state_dir(session_id).glob("mcp-*.json")):
            try:
                data = json.loads(path.read_text("utf-8"))
                if data["alias"] != self.alias(session_id, data["plugin"], data["server"]):
                    continue
                states.append(data)
            except (OSError, ValueError, KeyError, TypeError):
                continue
        return states

    async def _save(self, session_id: str, state: dict[str, Any]) -> None:
        def write() -> None:
            directory = self._state_dir(session_id)
            path = directory / (state["alias"] + ".json")
            if state["server"] is None and state.get("error") is None:
                path.unlink(missing_ok=True)
                return
            directory.mkdir(parents=True, exist_ok=True)
            temporary = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
            temporary.write_text(json.dumps(state, ensure_ascii=False), "utf-8")
            temporary.replace(path)

        # Reuse the session mutation guard shared with deletion/materialization;
        # a deleted session must not be followed by a recreated metadata folder.
        await run_sync_cancellation_safe(self._mutation, session_id, write)

    def forget_session(self, session_id: str) -> None:
        """Release per-plugin locks after the session deletion fence has drained."""
        for key in list(self._locks):
            if key[0] == session_id:
                self._locks.pop(key, None)

    def _get(self, session_id: str, alias: str) -> dict[str, Any]:
        for state in self.snapshot(session_id):
            if state["alias"] == alias:
                return state
        raise ValueError("MCP server 不属于当前会话或尚未准备")

    def _command(self, session_id: str, state: dict[str, Any], arguments: Sequence[str] = ()) -> str:
        root = self._runtime_root(session_id)
        path = runtime_path(root, "mcp", state["alias"] + ".py")
        return runtime_command(root, [runtime_python(root), path, *arguments])

    async def _materialize(self, session_id: str, state: dict[str, Any]) -> None:
        runtime = self._sandbox_runtime(session_id)
        root = self._runtime_root(session_id)
        script_path = runtime_path(root, "mcp", state["alias"] + ".py")
        descriptor = PluginMCPServer(state["server"], state["config"], state["auth"])
        # The executable wrapper is platform-owned. Its saved descriptor never
        # changes on deselection; rebuilding it also restores recreated runtimes.
        temporary = script_path + "." + uuid.uuid4().hex + ".tmp"
        await runtime.write_file_confined(
            temporary,
            build_mcp_script(
                descriptor,
                runtime_path(root, "plugins", state["plugin"]),
                runtime_path(root, "plugin-data", state["plugin"]),
                runtime_root=root,
                tool_aliases={tool["toolName"]: tool["name"] for tool in state["tools"]},
                model_tools=[tool for tool in state["tools"] if tool_visible_to(tool, "model")],
                sdk_generation=state.get("sdk_generation", "2"),
            ),
            root=root,
        )
        publish = f"import os; os.replace({temporary!r}, {script_path!r})"
        result = await runtime.run_command(runtime_python_script(root, publish), timeout=75)
        if result.timed_out:
            raise PluginMCPPreparationError(
                MCP_ERROR_TIMEOUT, "MCP 运行入口准备超时，请重试"
            )
        if result.exit_code != 0 or result.timed_out:
            raise ValueError("MCP 运行入口准备失败")

    async def _record_cancelled(self, session_id: str, plugin: str, config: PluginMCPConfig) -> None:
        previous = {state["server"]: state for state in self.snapshot(session_id) if state["plugin"] == plugin}
        for name in [None, *config.servers]:
            state = previous.get(name) or {
                "alias": self.alias(session_id, plugin, name), "plugin": plugin,
                "server": name, "tools": [],
            }
            if name in config.servers:
                server = config.servers[name]
                state.setdefault("config", server.config)
                state.setdefault("auth", server.auth)
            state.update(
                status="error",
                error="MCP 准备已取消，可重试",
                error_code=MCP_ERROR_CANCELLED,
            )
            try:
                await self._save(session_id, state)
            except Exception:
                # A deleted session must stay deleted, and cancellation must win.
                break

    #: 插件包里的 2.x / 1.x 导入签名，用于发现前静态判定 SDK 代次。
    #: 只做文本嗅探，不执行插件代码；未命中时按 2.x 基线跑，由 mcp_sdk_mismatch 兜底。
    _SDK_SIGNATURES = (("mcp.server.mcpserver", "2"), ("mcp.server.fastmcp", "1"))
    _SDK_SNIFF_BYTES = 64 * 1024

    @classmethod
    def _detect_sdk_generation(cls, package: Path, config: Mapping[str, Any]) -> str | None:
        """Best-effort guess of the MCP SDK major a stdio plugin server targets.

        插件包树对沙盒可写，所以读取必须按不可信输入处理：路径要 confine 回包内、
        拒绝符号链接、并按字节上限读（见 ``read_manifest_bytes``）。任何异常都当成
        「没嗅探到」，交给运行期的 mcp_sdk_mismatch 兜底。
        """
        if config.get("type") != "stdio":
            return None
        try:
            root = package.resolve(strict=True)
            # 只看这个 server 自己声明的包根入口文件：包内其它 .py 可能属于同包另一个
            # server（甚至另一种语言的项目），按它猜代次会把无关 server 钉到 1.x。
            # 入口不在包根（node 命令、`python3 -m pkg`、`src/server.py`…）就不猜。
            candidates: list[Path] = []
            for value in (config.get("command"), *config.get("args", [])):
                if not isinstance(value, str) or not value.endswith(".py"):
                    continue
                relative = value.replace("${PLUGIN_ROOT}", "").lstrip("/\\")
                if relative != Path(relative).name:
                    continue
                candidates.append(root / relative)
        except (OSError, ValueError, RuntimeError):
            return None
        seen: set[Path] = set()
        for path in candidates:
            if path.is_symlink():
                continue
            try:
                resolved = path.resolve(strict=True)
                resolved.relative_to(root)
            except (OSError, ValueError, RuntimeError):
                continue
            if resolved in seen:
                continue
            seen.add(resolved)
            try:
                content = read_manifest_bytes(resolved, cls._SDK_SNIFF_BYTES)
            except OSError:
                # 不可读的候选（socket、权限、EMFILE…）只跳过这一个文件：
                # 嗅探是尽力而为，不能把整个插件的准备拖累成失败。
                continue
            if content is None:
                continue
            text = content.decode("utf-8", errors="replace")
            for signature, generation in cls._SDK_SIGNATURES:
                if signature in text:
                    return generation
        return None

    async def _discover_tools(self, session_id: str, state: dict[str, Any]) -> list[dict[str, Any]]:
        result = await self.execute(session_id, state["alias"], ["--discover", "--json"])
        try:
            tools = json.loads(result.output)
        except json.JSONDecodeError as exc:
            raise PluginMCPPreparationError(
                MCP_ERROR_MALFORMED, "MCP 工具列表格式无效"
            ) from exc
        if isinstance(tools, dict) and tools.get("isError") is True:
            raise self._protocol_failure(tools)
        if result.exit_code != 0 or result.timed_out or result.truncated or not isinstance(tools, list):
            if result.timed_out:
                raise PluginMCPPreparationError(MCP_ERROR_TIMEOUT, "MCP 工具发现超时，请重试")
            raise PluginMCPPreparationError(MCP_ERROR_MALFORMED, "MCP 工具列表格式无效")
        if not all(isinstance(tool, dict) and isinstance(tool.get("name"), str) and isinstance(tool.get("toolName"), str) for tool in tools):
            raise PluginMCPPreparationError(MCP_ERROR_MALFORMED, "MCP 工具列表格式无效")
        return tools

    async def prepare_plugin(self, session_id: str, plugin: str, package: Path) -> list[dict[str, Any]]:
        config = PluginMCPConfig()
        try:
            # Fail before parsing, persisting, or invoking the optional daemon
            # package callback.  The callback belongs to daemon asset sync and
            # is intentionally outside the plugin MCP execution boundary.
            self._sandbox_runtime(session_id)
            async with self._locks.setdefault((session_id, plugin), asyncio.Lock()):
                config = await asyncio.to_thread(load_plugin_mcp, package)
                previous = {state["server"]: state for state in self.snapshot(session_id) if state["plugin"] == plugin}
                errors: dict[str | None, str] = dict(config.errors)
                if config.error:
                    errors[None] = config.error
                elif None in previous:
                    previous[None]["error"] = None
                    await self._save(session_id, previous[None])
                for name, error in errors.items():
                    state = previous.get(name) or {
                        "alias": self.alias(session_id, plugin, name), "plugin": plugin,
                        "server": name, "tools": [],
                    }
                    state["error"] = error
                    state["error_code"] = MCP_ERROR_MALFORMED
                    state["status"] = "error"
                    await self._save(session_id, state)
                for name, server in config.servers.items():
                    state = previous.get(name)
                    if state is None or "config" not in state:
                        state = {
                            "alias": self.alias(session_id, plugin, name), "plugin": plugin,
                            "server": name, "config": server.config, "auth": server.auth,
                            "tools": [], "error": None,
                        }
                    state["command"] = self._command(session_id, state)
                    state["status"] = "preparing"
                    if "sdk_generation" not in state:
                        state["sdk_generation"] = self._detect_sdk_generation(package, server.config) or "2"
                    await self._save(session_id, state)
                    try:
                        await self._materialize(session_id, state)
                        try:
                            tools = await self._discover_tools(session_id, state)
                        except PluginMCPPreparationError as exc:
                            # 客户历史 server 可能按另一个 SDK 代写：换到它需要的代重试一次。
                            # 命中后固定在 state，后续调用不再探测；两次都不通则保留错误。
                            needed = exc.sdk_generation
                            if (
                                exc.code != MCP_ERROR_SDK_MISMATCH
                                or needed not in {"1", "2"}
                                or needed == state["sdk_generation"]
                            ):
                                raise
                            # 先按新一代重建入口脚本，成功了才把代次写回 state：重建失败
                            # （含取消）就地回滚，避免「state 记了新代、脚本还是旧代」把
                            # 后续的换代重试挡死。发现重试失败则保留新代——脚本已经是它了。
                            previous_generation = state["sdk_generation"]
                            state["sdk_generation"] = needed
                            try:
                                await self._materialize(session_id, state)
                            except BaseException:
                                state["sdk_generation"] = previous_generation
                                raise
                            tools = await self._discover_tools(session_id, state)
                        revision = self._revision(plugin, name, tools)
                        history = list(state.get("revision_history") or [])
                        if state.get("revision") != revision:
                            state["revision"] = revision
                            if revision not in history:
                                history.append(revision)
                            state["revision_history"] = history
                        state["tools"] = tools
                        await self._materialize(session_id, state)
                        state["error"] = None
                        state.pop("error_code", None)
                    except PluginMCPPreparationError as exc:
                        state["error"] = str(exc)
                        state["error_code"] = exc.code
                    except Exception:
                        # Runtime/CLI exceptions may carry credentials or protocol data.
                        state["error"] = "MCP 暂不可用，请检查执行环境、服务和凭据后重试"
                        state["error_code"] = MCP_ERROR_DISCOVERY
                    state["status"] = "ready" if state["error"] is None else "error"
                    await self._save(session_id, state)
                return [state for state in self.snapshot(session_id) if state["plugin"] == plugin]
        except asyncio.CancelledError:
            await run_async_cancellation_safe(
                self._record_cancelled(session_id, plugin, config)
            )
            raise

    async def execute(
        self, session_id: str, alias: str, arguments: Sequence[str], *,
        stdin: Mapping[str, Any] | None = None,
    ) -> ExecuteResult:
        state = self._get(session_id, alias)
        if "config" not in state:
            raise ValueError("MCP server 配置无效")
        runtime = self._sandbox_runtime(session_id)
        root = self._runtime_root(session_id)
        request_id = uuid.uuid4().hex
        output = runtime_path(root, "mcp", "requests", request_id + ".output")
        temporary = [output]
        options = ["--output-file", output]
        try:
            if stdin is not None:
                source = runtime_path(root, "mcp", "requests", request_id + ".input")
                temporary.append(source)
                await runtime.write_file_confined(source, json.dumps(dict(stdin), ensure_ascii=False), root=root)
                options += ["--input-file", source]
            command = self._command(session_id, state, [*options, *arguments])
            # Ambient credentials come from this runtime; never forward BA bearer/env.
            result = await runtime.run_command(command, timeout=90)
            if result.timed_out:
                return ExecuteResult(
                    json.dumps(
                        {
                            "isError": True,
                            "errorCode": MCP_ERROR_TIMEOUT,
                            "content": [{"type": "text", "text": "MCP 调用超时，请重试"}],
                        },
                        ensure_ascii=False,
                    ),
                    exit_code=1,
                )
            try:
                content = await runtime.read_file_bytes(output, max_bytes=4 * 1024 * 1024)
            except FileNotFoundError:
                # A launcher/setup error can happen before its result file exists.
                payload = json.loads(result.output)
                if not isinstance(payload, dict) or payload.get("isError") is not True:
                    raise ValueError("MCP 运行入口未返回结果")
                return result
            return ExecuteResult(content.decode("utf-8"), exit_code=result.exit_code, timed_out=result.timed_out)
        except asyncio.CancelledError:
            raise
        except Exception:
            return ExecuteResult(
                json.dumps(
                    {
                        "isError": True,
                        "errorCode": MCP_ERROR_MALFORMED,
                        "content": [
                            {
                                "type": "text",
                                "text": "MCP 结果不可用或超过 4 MiB 上限，请重试",
                            }
                        ],
                    },
                    ensure_ascii=False,
                ),
                exit_code=1,
            )
        finally:
            remove = "from pathlib import Path; " + "; ".join(f"Path({path!r}).unlink(missing_ok=True)" for path in temporary)
            try:
                await runtime.run_command(runtime_python_script(root, remove), timeout=5)
            except Exception:
                pass

    @staticmethod
    def _protocol_error(payload: dict[str, Any]) -> str:
        text = "\n".join(
            item["text"] for item in payload.get("content", [])
            if isinstance(item, dict) and isinstance(item.get("text"), str)
        )
        return text[:1000] or "MCP 暂不可用，请重试"

    @classmethod
    def _protocol_failure(cls, payload: dict[str, Any]) -> PluginMCPPreparationError:
        declared = payload.get("errorCode")
        if declared == MCP_ERROR_SDK_MISMATCH:
            generation = payload.get("sdkGeneration")
            text = cls._protocol_error(payload)
            return PluginMCPPreparationError(
                declared,
                text,
                generation if generation in {"1", "2"} else None,
            )
        if isinstance(declared, str) and declared in {
            MCP_ERROR_MISSING_CREDENTIALS,
            MCP_ERROR_AUTHENTICATION,
            MCP_ERROR_UNREACHABLE,
            MCP_ERROR_MALFORMED,
            MCP_ERROR_TIMEOUT,
            MCP_ERROR_DISCOVERY,
        }:
            text = cls._protocol_error(payload)
            return PluginMCPPreparationError(declared, text)
        text = cls._protocol_error(payload)
        lowered = text.lower()
        if "超时" in text or "timed out" in lowered or "timeout" in lowered:
            code = MCP_ERROR_TIMEOUT
        elif "未配置" in text or "credential" in lowered or "token" in lowered:
            code = MCP_ERROR_MISSING_CREDENTIALS
        elif "401" in text or "403" in text or "认证失败" in text:
            code = MCP_ERROR_AUTHENTICATION
        elif any(word in text for word in ("不可达", "连接", "unreachable", "connect", "server 调用失败")):
            code = MCP_ERROR_UNREACHABLE
        else:
            code = MCP_ERROR_DISCOVERY
        return PluginMCPPreparationError(code, text)

    @staticmethod
    def _parse_operation(result: ExecuteResult) -> Any:
        if result.timed_out or result.truncated:
            raise ValueError("MCP 调用超时或返回内容不完整")
        try:
            payload = json.loads(result.output)
        except ValueError as exc:
            raise ValueError("MCP 返回格式无效") from exc
        if result.exit_code != 0 and not (isinstance(payload, dict) and payload.get("isError") is True):
            raise ValueError("MCP 调用失败，请检查执行环境、服务和凭据")
        return payload

    async def _json_operation(
        self, session_id: str, alias: str, arguments: Sequence[str], *,
        stdin: Mapping[str, Any] | None = None,
    ) -> Any:
        result = await self.execute(session_id, alias, arguments, stdin=stdin)
        payload = self._parse_operation(result)
        # 懒加载的 1.x/2.x 代码可能在发现阶段不报错、调用时才暴露；换代重试一次。
        # 只有本地 stdio server 才由我们决定用哪个 SDK 代次。
        if (
            isinstance(payload, dict)
            and payload.get("errorCode") == MCP_ERROR_SDK_MISMATCH
            and self._get(session_id, alias).get("config", {}).get("type") == "stdio"
        ):
            needed = payload.get("sdkGeneration")
            state = self._get(session_id, alias)
            if needed in {"1", "2"}:
                # 与 prepare_plugin 共用同一把插件锁：换代要重建入口脚本 + 落盘，两步都在
                # await 点，与并发 prepare 交错会变成「state 一代、磁盘脚本另一代」。
                # 锁内重读一次：等锁期间别人可能已经换好了。
                async with self._locks.setdefault((session_id, state["plugin"]), asyncio.Lock()):
                    state = self._get(session_id, alias)
                    if state.get("sdk_generation") != needed:
                        state["sdk_generation"] = needed
                        # 先重建入口脚本再落盘：重建失败就不写 state，下一次调用仍会尝试换代。
                        await self._materialize(session_id, state)
                        await self._save(session_id, state)
                result = await self.execute(session_id, alias, arguments, stdin=stdin)
                payload = self._parse_operation(result)
        return payload

    def legacy_cli_source_for_command(
        self, session_id: str, command: str, tool_name: str
    ) -> tuple[dict[str, Any], dict[str, Any]] | None:
        """Compatibility for plugin CLI MCP Apps, not native MCP attribution.

        Legacy CLI receipts have no server identity. Until that transport is
        migrated, authenticate only registered direct entry calls. Native
        session tools use their frozen catalog and never enter this parser.
        """
        if "\n" in command or "\r" in command:
            return None
        command = command.strip()
        windows = bool(PureWindowsPath(self._runtime_root(session_id)).drive)
        for state in self.snapshot(session_id):
            if "config" not in state:
                continue
            prefix = self._command(session_id, state)
            if not command.startswith(prefix) or (len(command) > len(prefix) and not command[len(prefix)].isspace()):
                continue
            remaining = command[len(prefix):].strip()
            if "`" in remaining or "$(" in remaining:
                return None
            if windows:
                arguments = []
                while remaining:
                    match = re.match(r"'(?:[^']|'')*'|[A-Za-z0-9_.:/=+-]+", remaining)
                    if match is None or (match.end() < len(remaining) and not remaining[match.end()].isspace()):
                        break
                    value = match.group()
                    arguments.append(value[1:-1].replace("''", "'") if value.startswith("'") else value)
                    remaining = remaining[match.end():].lstrip()
                if remaining:
                    continue
            else:
                try:
                    # Merging stderr into stdout does not replace the registered
                    # process or its output source. Other shell syntax stays rejected.
                    remaining = re.sub(r"\s+2>&1$", "", remaining)
                    lexer = shlex.shlex(remaining, posix=True, punctuation_chars=";&|()<>")
                    lexer.whitespace_split = True
                    lexer.commenters = ""
                    tokens = list(lexer)
                    if any(token and (all(char in ";&|()<>" for char in token) or token.startswith("#") or "$" in token) for token in tokens):
                        return None
                    arguments = tokens
                except ValueError:
                    return None
            seen = set()
            while arguments and arguments[0] in {"--input-file", "--output-file"}:
                if len(arguments) < 3 or arguments[0] in seen:
                    return None
                seen.add(arguments[0])
                arguments = arguments[2:]
            if len(arguments) < 2 or arguments[0] != "--call" or arguments[1] != tool_name:
                continue
            matches = [tool for tool in state["tools"] if tool["toolName"] == tool_name]
            if len(matches) == 1:
                return state, matches[0]
        return None

    async def read_resource(self, session_id: str, alias: str, uri: str) -> Any:
        return await self._json_operation(session_id, alias, ["--read-resource", uri])

    async def call_tool(
        self, session_id: str, alias: str, tool_name: str, arguments: Mapping[str, Any]
    ) -> Any:
        state = self._get(session_id, alias)
        matches = [tool["name"] for tool in state["tools"] if tool["toolName"] == tool_name]
        if len(matches) != 1 or not matches[0] or matches[0].startswith(("-", "@")):
            raise ValueError("工具不属于原 MCP server 或工具名称不唯一")
        return await self._json_operation(session_id, alias, ["--call", tool_name, "--stdin"], stdin=arguments)
