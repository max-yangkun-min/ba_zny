"""Protocols and result types for host sandbox providers."""

from __future__ import annotations

from collections.abc import AsyncIterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, Protocol, runtime_checkable

from blade_agent.core.protocols.execution import ExecuteResult, LsEntry


@runtime_checkable
class SandboxProvider(Protocol):
    @property
    def id(self) -> str: ...

    @property
    def root(self) -> Path: ...

    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> ExecuteResult: ...

    async def read_file(self, path: str) -> str: ...

    async def read_baked_agents_md(self) -> str | None: ...

    def cached_agents_md(self) -> str | None: ...

    async def write_file(self, path: str, content: str) -> None: ...

    async def list_directory(self, path: str = ".") -> list[LsEntry]: ...

    async def start(self) -> None: ...

    async def stop(self) -> None: ...


@dataclass(frozen=True, slots=True)
class SandboxExecChunk:
    kind: Literal["stdout", "stderr", "end"]
    data: str = ""
    exit_code: int | None = None
    timed_out: bool = False


@runtime_checkable
class StreamingProvider(Protocol):
    def execute_stream(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> AsyncIterator[SandboxExecChunk]: ...


@runtime_checkable
class DepsInstallProvider(Protocol):
    async def install_requirements(
        self,
        *,
        cache_key: str,
        sandbox_type: str = "default",
        requirements_path: str | None = None,
        pyproject_path: str | None = None,
        inline_packages: list[str] | None = None,
    ) -> None: ...


@runtime_checkable
class BackgroundProvider(Protocol):
    async def start_background(
        self,
        bg_id: str,
        command: str,
        *,
        cwd: str,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> None: ...

    async def stop_background(
        self,
        bg_id: str,
        *,
        sandbox_type: str = "default",
    ) -> None: ...

    async def read_background_status(self, bg_id: str) -> dict[str, Any] | None: ...

    async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str: ...
