"""Provisional capability protocols for runtime execution."""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, Protocol, runtime_checkable

from ..runtime.types import ToolResult


@dataclass(frozen=True, slots=True)
class ExecuteResult:
    output: str
    exit_code: int | None = None
    truncated: bool = False
    timed_out: bool = False


@dataclass(frozen=True, slots=True)
class ExecChunk:
    kind: Literal["stdout", "stderr", "end"]
    data: str = ""
    exit_code: int | None = None
    timed_out: bool = False


@dataclass(frozen=True, slots=True)
class ReadResult:
    content: str
    checksum: str
    total_lines: int


@dataclass(frozen=True, slots=True)
class WriteResult:
    chars_written: int
    path: str
    host_accessible: bool = True


@dataclass(frozen=True, slots=True)
class EditResult:
    path: str
    host_accessible: bool = True


@dataclass(frozen=True, slots=True)
class LsEntry:
    name: str
    is_dir: bool
    size: int


@dataclass(frozen=True, slots=True)
class GrepMatch:
    path: str
    line_number: int
    line: str


@runtime_checkable
class CommandRunner(Protocol):
    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: Mapping[str, str] | None = None,
    ) -> ExecuteResult: ...

    def run_command_stream(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: Mapping[str, str] | None = None,
    ) -> AsyncIterator[ExecChunk]: ...

    async def run_background(
        self,
        command: str,
        *,
        cwd: str = ".",
        task_id: str | None = None,
        description: str = "",
        env: Mapping[str, str] | None = None,
        on_complete: Callable[[dict[str, object]], None] | None = None,
    ) -> str: ...

    async def get_background_status(self, task_id: str) -> dict[str, Any] | None: ...

    async def stop_background(self, task_id: str) -> str: ...

    @property
    def workspace_root(self) -> Path: ...


@runtime_checkable
class FileSystem(Protocol):
    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult: ...

    async def write_file(self, path: str, content: str) -> WriteResult: ...

    async def write_file_confined(
        self,
        path: str,
        content: str,
        *,
        root: str,
    ) -> WriteResult: ...

    async def edit_file(self, path: str, old: str, new: str) -> EditResult: ...

    async def list_directory(self, path: str = ".") -> list[LsEntry]: ...

    async def grep(
        self,
        pattern: str,
        *,
        path: str = ".",
        include: str | None = None,
    ) -> list[GrepMatch]: ...


@runtime_checkable
class SkillRunner(Protocol):
    async def run_skill_tool(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any] | None = None,
        env: Mapping[str, str] | None = None,
    ) -> ToolResult: ...


# 在工具执行时按会话解析用户配置的环境变量。
# 入参为 (session_id, skill_id|None)，skill_id 为 None 时返回 global 桶 + runtime_env，
# 否则额外合并对应 skill 桶。返回值不含宿主 os.environ。
EnvResolver = Callable[[str, str | None], dict[str, str]]


@runtime_checkable
class BackgroundTaskManager(Protocol):
    async def run(
        self,
        command: str,
        *,
        cwd: str | None = None,
        description: str | None = None,
        owner: str | None = None,
        timeout: float | None = None,
        env: dict[str, str] | None = None,
    ) -> str: ...

    def take_agent_notifications(self) -> list[dict[str, object]]:
        """Terminal tasks the agent has not been told about yet.

        Peeking only. The caller marks a task via :meth:`mark_notified` after it
        has durably appended the notification, which is what makes delivery
        at-least-once instead of at-most-once.
        """
        ...

    def mark_notified(self, task_id: str) -> None: ...

    def get_output(self, task_id: str, *, tail: int | None = None) -> str | None:
        """Read the log. Stateless: never consumes a pending notification."""
        ...

    async def get_status(self, task_id: str) -> dict[str, object] | None: ...

    async def list_tasks(self) -> list[dict[str, object]]: ...

    async def has_running(self) -> bool: ...

    async def stop(self, task_id: str) -> dict[str, object]: ...

    async def stop_all(self) -> None: ...


@runtime_checkable
class ExecutionRuntime(CommandRunner, FileSystem, SkillRunner, Protocol):
    def drop_session(self, session_id: str) -> None: ...

    async def drop_session_async(self, session_id: str) -> None: ...

    def background_manager_for_session(
        self, session_id: str
    ) -> BackgroundTaskManager | None: ...

    async def sandbox_agents_md_for_session(self, session_id: str) -> str | None: ...
