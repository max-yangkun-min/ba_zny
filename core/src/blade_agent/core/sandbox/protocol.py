"""Protocols and result types for sandboxed execution environments."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Literal, Mapping, Protocol, TypeAlias, runtime_checkable

from collections.abc import AsyncIterator


@dataclass(frozen=True, slots=True)
class ExecuteResult:
    """Result of a command execution."""

    output: str
    exit_code: int | None = None
    truncated: bool = False
    timed_out: bool = False


@dataclass(frozen=True, slots=True)
class ReadResult:
    """Result of reading a text file."""

    content: str
    checksum: str
    total_lines: int


@dataclass(frozen=True, slots=True)
class WriteResult:
    """Result of writing a file."""

    chars_written: int
    path: str


@dataclass(frozen=True, slots=True)
class EditResult:
    """Result of editing a file."""

    path: str


@dataclass(frozen=True, slots=True)
class LsEntry:
    """Directory entry returned by ``ls``."""

    name: str
    is_dir: bool
    size: int


@dataclass(frozen=True, slots=True)
class GrepMatch:
    """Single grep match."""

    path: str
    line_number: int
    line: str


@runtime_checkable
class SandboxProvider(Protocol):
    """第三方沙盒实现接口。

    实现此接口以支持新的沙盒后端（如 Docker、远程服务器）。
    只需实现 4 个核心方法 + 2 个生命周期方法。

    所有 path 参数为沙盒内相对路径（如 "src/main.py"）。
    """

    @property
    def id(self) -> str: ...

    @property
    def root(self) -> Path:
        """宿主机侧的沙盒根目录。"""
        ...

    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> ExecuteResult: ...

    async def read_file(self, path: str) -> str:
        """读取文件全部内容。文件不存在时抛 FileNotFoundError。"""
        ...

    async def write_file(self, path: str, content: str) -> None:
        """写入文件（覆盖）。自动创建父目录。"""
        ...

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        """列出目录内容。目录不存在时抛 FileNotFoundError。"""
        ...

    async def start(self) -> None:
        """准备沙盒（如拉取镜像、启动容器）。"""
        ...

    async def stop(self) -> None:
        """清理沙盒资源。"""
        ...


SandboxProviderFactory: TypeAlias = Callable[[Path], SandboxProvider]


# ---------------------------------------------------------------------------
# Capability 协议所需的数据类型
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class SandboxExecChunk:
    """流式命令输出块。"""

    kind: Literal["stdout", "stderr", "end"]
    data: str = ""
    exit_code: int | None = None
    timed_out: bool = False


@dataclass(slots=True)
class SandboxInteractiveChunk:
    """交互式 CLI 输出块。"""

    kind: Literal["stdout", "stderr", "end"]
    data: str = ""
    exit_code: int | None = None


class InteractiveSession:
    """双向交互式会话，支持 async for 读取输出和 send_stdin 写入。"""

    def __init__(self) -> None:
        self._output_queue: asyncio.Queue[SandboxInteractiveChunk] = asyncio.Queue()
        self._stdin_callback: Any = None
        self._reader_task: Any = None
        self._forward_task: Any = None
        self._closed = False

    @property
    def closed(self) -> bool:
        return self._closed

    async def send_stdin(self, data: str) -> None:
        if self._stdin_callback is None:
            raise RuntimeError("InteractiveSession 未绑定 stdin 回调")
        await self._stdin_callback(data)

    def _push(self, chunk: SandboxInteractiveChunk) -> None:
        self._output_queue.put_nowait(chunk)

    def __aiter__(self) -> InteractiveSession:
        return self

    async def __anext__(self) -> SandboxInteractiveChunk:
        if self._closed:
            raise StopAsyncIteration
        chunk = await self._output_queue.get()
        if chunk.kind == "end":
            self._closed = True
        return chunk


# ---------------------------------------------------------------------------
# Capability 子协议
# ---------------------------------------------------------------------------


@runtime_checkable
class StreamingProvider(Protocol):
    """支持流式命令输出的 provider。"""

    async def execute_stream(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> AsyncIterator[SandboxExecChunk]: ...


@runtime_checkable
class InteractiveProvider(Protocol):
    """支持交互式 CLI 会话的 provider。"""

    async def exec_interactive(
        self,
        command: str,
        *,
        cwd: str | None = None,
        timeout: float = 300,
    ) -> InteractiveSession: ...


@runtime_checkable
class DepsInstallProvider(Protocol):
    """支持容器内依赖安装的 provider。"""

    async def install_requirements(
        self,
        *,
        cache_key: str,
        sandbox_type: str = "default",
        requirements_path: str | None = None,
        pyproject_path: str | None = None,
        inline_packages: list[str] | None = None,
    ) -> None: ...
