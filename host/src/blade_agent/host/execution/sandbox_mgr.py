"""Sandbox lifecycle and delegation manager."""

from __future__ import annotations

from collections.abc import AsyncIterator, Mapping
from pathlib import Path

from blade_agent.core.protocols.execution import EditResult, GrepMatch, LsEntry, ReadResult, WriteResult

from ..sandbox import LocalSandboxProvider, Sandbox, SandboxExecChunk, SandboxProvider


class SandboxManager:
    """Own a sandbox instance and expose delegated operations."""

    def __init__(
        self,
        workspace_root: Path,
        *,
        provider: SandboxProvider | None = None,
        default_timeout: float = 120.0,
    ) -> None:
        self._workspace_root = workspace_root.resolve()
        self._workspace_root.mkdir(parents=True, exist_ok=True)
        self._sandbox = Sandbox(
            provider or LocalSandboxProvider(self._workspace_root),
            default_timeout=default_timeout,
        )

    @property
    def sandbox(self) -> Sandbox:
        return self._sandbox

    @property
    def workspace_root(self) -> Path:
        return self._workspace_root

    async def start(self) -> None:
        await self._sandbox.start()

    async def stop(self) -> None:
        await self._sandbox.stop()

    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ):
        return await self._sandbox.execute(
            command,
            cwd=cwd,
            timeout=timeout,
            env=env,
            sandbox_type=sandbox_type,
        )

    async def run_command_stream(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> AsyncIterator[SandboxExecChunk]:
        async for chunk in self._sandbox.execute_stream(
            command,
            cwd=cwd,
            timeout=timeout,
            env=env,
            sandbox_type=sandbox_type,
        ):
            yield chunk

    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        return await self._sandbox.read(path, offset=offset, limit=limit)

    async def write_file(self, path: str, content: str) -> WriteResult:
        return await self._sandbox.write(path, content)

    async def edit_file(self, path: str, old: str, new: str) -> EditResult:
        return await self._sandbox.edit(path, old, new)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        return await self._sandbox.ls(path)

    async def grep(
        self,
        pattern: str,
        *,
        path: str = ".",
        fixed_string: bool = True,
    ) -> list[GrepMatch]:
        return await self._sandbox.grep(pattern, path=path, fixed_string=fixed_string)
