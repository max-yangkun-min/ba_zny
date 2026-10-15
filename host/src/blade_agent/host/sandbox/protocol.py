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
    """Launch and address background processes inside a sandbox.

    The provider owns only what needs the sandbox: starting a detached wrapper,
    proving that a recorded pgid is still that wrapper, and signalling it. All
    status lives in the control directory, so there is no status method here.
    """

    async def start_background(
        self,
        bg_id: str,
        command: str,
        *,
        cwd: str,
        run_nonce: str,
        description: str = "",
        owner: str | None = None,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> None: ...

    async def probe_background_identities(
        self,
        specs: Mapping[int, str],
        *,
        sandbox_type: str = "default",
    ) -> dict[int, Any]:
        """Map each pgid to MATCH / MISMATCH / UNKNOWN.

        UNKNOWN means the probe could not run. It must never be collapsed into
        MISMATCH: that turns a transient sandbox outage into a permanent `lost`.
        """
        ...

    async def signal_background_group(
        self,
        pgid: int,
        *,
        sig: str = "TERM",
        sandbox_type: str = "default",
    ) -> bool: ...

    def background_host_root(self) -> Path: ...

    async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str: ...


@dataclass(frozen=True)
class SandboxExecutionBinding:
    """Live sandbox execution address, never a persisted session setting."""

    sandbox_address: str
    container_id: str
