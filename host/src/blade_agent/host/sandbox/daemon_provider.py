"""通过 WebSocket 将操作转发到用户本地 daemon 的 SandboxProvider。"""

from __future__ import annotations

import asyncio
import logging
import uuid
from collections.abc import AsyncIterator, Callable, Mapping
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import TYPE_CHECKING

from blade_agent.core.protocols.execution import ExecuteResult, LsEntry

from .protocol import SandboxExecChunk

if TYPE_CHECKING:
    from blade_agent.server.daemon_registry import DaemonRegistry

logger = logging.getLogger(__name__)


def daemon_native_path(root: str, *parts: str) -> str:
    path_type = (
        PureWindowsPath
        if PureWindowsPath(root).drive or "\\" in root
        else PurePosixPath
    )
    return str(path_type(root).joinpath(*parts))


def daemon_session_home(workspace_path: str) -> str:
    path_type = (
        PureWindowsPath
        if PureWindowsPath(workspace_path).drive or "\\" in workspace_path
        else PurePosixPath
    )
    return str(path_type(workspace_path).parent.parent)


class DaemonRpcError(Exception):
    """daemon RPC 失败。

    ``code`` 来自 daemon 的 ``errorResponse``（``not_found`` /
    ``permission_denied`` / ``bad_params`` / ``internal`` ...），传输层断连没有
    code。调用方据此区分"文件不存在"和"这次读不到"，不要靠错误文本猜。
    """

    def __init__(self, message: str, *, code: str = "") -> None:
        super().__init__(message)
        self.code = code


def _read_failure(path: str, exc: DaemonRpcError) -> OSError:
    """把 daemon 的读失败翻成调用方能区分的异常。

    只有 daemon 明确报 ``not_found`` 才是"文件不存在"；断连、超时、权限不足这
    类失败必须保持成普通 ``OSError``——原来一律翻成 ``FileNotFoundError``，上层
    只能把 daemon 掉线当成"文件没有"，本该重试的故障就被静默成了正常结果。
    """
    if exc.code == "not_found":
        return FileNotFoundError(str(exc))
    return OSError(f"读取 daemon 文件失败 {path}: {exc}")


class DaemonSandboxProvider:
    """通过 daemon WebSocket 连接执行命令和文件操作。

    实现 SandboxProvider + StreamingProvider 协议。
    不实现 DepsInstallProvider（daemon 环境由用户自行管理）。
    """

    def __init__(
        self,
        daemon_registry: DaemonRegistry,
        daemon_id: str,
        workspace_path: str,
        session_id: str,
        user_home: str,
        sandbox_id: str | None = None,
        api_url: str | None = None,
        runtime_generation: int = 1,
        generation_is_current: Callable[[], bool] | None = None,
    ) -> None:
        self._registry = daemon_registry
        self._daemon_id = daemon_id
        self._session_id = session_id
        self._user_home = user_home
        self._api_url = api_url
        self.runtime_generation = runtime_generation
        self._generation_is_current = generation_is_current
        self._runtime_open = False
        self._runtime_open_lock = asyncio.Lock()
        self._id = sandbox_id or f"daemon-{uuid.uuid4().hex[:8]}"
        # workspace_path 是 daemon 端通过 init_session RPC 返回的真实绝对路径
        self._root_str = workspace_path
        # Sandbox 层对 daemon provider 不做路径翻译，原样透传给 daemon
        self.CONTAINER_SESSION_DIR = workspace_path
        self.passthrough_paths = True

    @property
    def id(self) -> str:
        return self._id

    def binding_is_current(self) -> bool:
        return self._generation_is_current is None or self._generation_is_current()

    async def _ensure_runtime_open(self) -> None:
        if self._runtime_open:
            return
        async with self._runtime_open_lock:
            if self._runtime_open:
                return
            response = await self._registry.send_request(self._daemon_id, "session_runtime_fence", {
                "runtime_session_id": self._session_id,
                "runtime_generation": self.runtime_generation,
                "action": "open",
            }, timeout=35)
            if not response.get("ok"):
                raise DaemonRpcError(response.get("error", "会话运行环境尚未开放"))
            self._runtime_open = True

    @property
    def root(self) -> Path:
        return Path(self._root_str)

    def rebind_workspace(self, root: Path, workspace_path: str) -> None:
        """Keep the daemon connection while moving its logical workspace."""
        del root
        self._root_str = workspace_path
        self.CONTAINER_SESSION_DIR = workspace_path

    def runtime_state_path(self, relative: Path) -> str:
        return daemon_native_path(
            self._user_home,
            ".blade",
            "runtime",
            self._session_id,
            *relative.parts,
        )

    async def remove_runtime_state(self) -> None:
        """Remove only the platform-owned state for this Session."""
        await self._rpc(
            "remove_directory",
            {"path": self.runtime_state_path(Path())},
            timeout=30,
        )

    async def _rpc(self, method: str, params: dict | None = None, timeout: float = 120) -> dict:
        from blade_agent.server.daemon_registry import DaemonDisconnected

        try:
            await self._ensure_runtime_open()
            response = await self._registry.send_request(
                self._daemon_id, method, {
                    **(params or {}),
                    "runtime_session_id": self._session_id,
                    "runtime_generation": self.runtime_generation,
                }, timeout=timeout
            )
        except DaemonDisconnected as exc:
            raise DaemonRpcError(str(exc)) from exc

        if not response.get("ok"):
            raise DaemonRpcError(
                response.get("error", "unknown daemon error"),
                code=str(response.get("code") or ""),
            )
        return response.get("result", {})

    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> ExecuteResult:
        execution_id = uuid.uuid4().hex
        prepared = False
        execution_env = dict(env) if env else {}
        if self._api_url:
            execution_env["BLADE_API_URL"] = self._api_url
        try:
            await self._rpc(
                "prepare_execution",
                {"execution_id": execution_id},
                timeout=10,
            )
            prepared = True
            result = await self._rpc(
                "execute_command",
                {
                    "execution_id": execution_id,
                    "command": command,
                    "cwd": cwd,
                    "agent_access": True,
                    "timeout_sec": int(timeout),
                    "env": execution_env or None,
                },
                timeout=timeout + 10,
            )
            return ExecuteResult(
                output=result.get("output", ""),
                exit_code=result.get("exit_code", 1),
                timed_out=result.get("timed_out", False),
            )
        except asyncio.CancelledError:
            try:
                await asyncio.wait_for(
                    self._rpc(
                        "cancel_execution",
                        {
                            "execution_id": execution_id,
                            "prepare_pending": not prepared,
                        },
                        timeout=1.0,
                    ),
                    timeout=1.0,
                )
            except Exception:
                logger.warning(
                    "cancel daemon execution failed: daemon=%s execution=%s",
                    self._daemon_id,
                    execution_id,
                    exc_info=True,
                )
            raise
        except DaemonRpcError as exc:
            return ExecuteResult(output=str(exc), exit_code=1)

    def execute_stream(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> AsyncIterator[SandboxExecChunk]:
        return self._execute_stream_fallback(
            command, cwd=cwd, timeout=timeout, env=env
        )

    async def _execute_stream_fallback(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
    ) -> AsyncIterator[SandboxExecChunk]:
        """非流式 fallback：执行完后一次性返回。"""
        result = await self.execute_command(
            command, cwd=cwd, timeout=timeout, env=env
        )
        if result.output:
            yield SandboxExecChunk(kind="stdout", data=result.output)
        yield SandboxExecChunk(kind="end", exit_code=result.exit_code)

    async def read_file(self, path: str) -> str:
        try:
            result = await self._rpc(
                "read_file",
                {"path": path, "agent_access": True},
            )
            if "error" in result:
                raise FileNotFoundError(result["error"])
            import base64
            content_b64 = result.get("content_base64", "")
            if content_b64:
                return base64.b64decode(content_b64).decode("utf-8", errors="replace")
            return result.get("content", "")
        except DaemonRpcError as exc:
            raise _read_failure(path, exc) from exc

    async def read_file_bytes(self, path: str, *, max_bytes: int | None = None) -> bytes:
        import base64

        params = {"path": path, "agent_access": True}
        if max_bytes is not None:
            if max_bytes <= 0:
                raise ValueError("文件读取上限必须为正数")
            params["max_bytes"] = max_bytes
        result = await self._rpc("read_file", params)
        encoded = result.get("content_base64", "")
        if max_bytes is not None and len(encoded) > 4 * ((max_bytes + 2) // 3):
            raise ValueError("文件超过读取大小上限")
        content = base64.b64decode(encoded)
        if max_bytes is not None and len(content) > max_bytes:
            raise ValueError("文件超过读取大小上限")
        return content

    async def write_file(self, path: str, content: str) -> None:
        import base64
        result = await self._rpc("write_file", {
            "path": path,
            "agent_access": True,
            "content_base64": base64.b64encode(content.encode("utf-8")).decode("ascii"),
        })
        if isinstance(result, dict) and "error" in result:
            raise IOError(result["error"])

    async def write_file_confined(
        self,
        path: str,
        content: str,
        *,
        root: str,
    ) -> None:
        import base64

        result = await self._rpc("write_file", {
            "path": path,
            "root": root,
            "content_base64": base64.b64encode(content.encode("utf-8")).decode("ascii"),
        })
        if isinstance(result, dict) and "error" in result:
            raise IOError(result["error"])

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        result = await self._rpc(
            "list_dir",
            {"path": path, "agent_access": True},
        )
        if isinstance(result, dict) and "error" in result:
            raise FileNotFoundError(result["error"])
        entries = []
        items = result if isinstance(result, list) else result.get("entries", [])
        for e in items:
            entries.append(LsEntry(
                name=e["name"],
                is_dir=e.get("is_dir", False),
                size=e.get("size", 0),
            ))
        return entries

    async def read_baked_agents_md(self) -> str | None:
        return None

    def cached_agents_md(self) -> str | None:
        return None

    async def start(self) -> None:
        pass

    async def stop(self) -> None:
        pass
