"""Session-scoped execution runtime router."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from blade_agent.core.protocols.execution import (
    EditResult,
    ExecutionRuntime,
    ExecuteResult,
    GrepMatch,
    LsEntry,
    ReadResult,
    WriteResult,
)
from blade_agent.core.runtime.types import ToolResult
from blade_agent.host.sandbox.protocol import SandboxProvider

from .local import LocalExecutionRuntime
from .sandbox_mgr import SandboxManager

SandboxProviderFactory = Callable[[Path, str], SandboxProvider | None]
SessionDirResolver = Callable[[str], Path]


class SessionExecutionRuntime(ExecutionRuntime):
    """Route execution calls to per-session runtimes rooted at each session dir."""

    def __init__(
        self,
        workspace_root: Path,
        *,
        session_dir_resolver: SessionDirResolver,
        sandbox_provider_factory: SandboxProviderFactory | None = None,
    ) -> None:
        self._workspace_root = Path(workspace_root).resolve()
        self._workspace_root.mkdir(parents=True, exist_ok=True)
        self._session_dir_resolver = session_dir_resolver
        self._sandbox_provider_factory = sandbox_provider_factory
        self._runtimes: dict[str, LocalExecutionRuntime] = {}

    @property
    def workspace_root(self) -> Path:
        return self._workspace_root

    def runtime_for_session(self, session_id: str) -> LocalExecutionRuntime:
        runtime = self._runtimes.get(session_id)
        if runtime is not None:
            return runtime

        session_dir = self._session_dir_resolver(session_id).resolve()
        sandbox_provider = (
            self._sandbox_provider_factory(session_dir, session_id)
            if self._sandbox_provider_factory is not None
            else None
        )
        runtime = LocalExecutionRuntime(
            SandboxManager(session_dir, provider=sandbox_provider),
        )
        self._runtimes[session_id] = runtime
        return runtime

    def background_manager_for_session(self, session_id: str):
        return self.runtime_for_session(session_id).background_manager

    def drop_session(self, session_id: str) -> None:
        runtime = self._runtimes.get(session_id)
        if runtime is None:
            return
        runtime.background_manager.stop_all()
        self._runtimes.pop(session_id, None)

    def _session_id_from_path(self, path: str) -> str:
        candidate = Path(path)
        resolved = (
            candidate.resolve()
            if candidate.is_absolute()
            else (self._workspace_root / candidate).resolve()
        )
        try:
            relative = resolved.relative_to(self._workspace_root)
        except ValueError as exc:
            raise ValueError(
                f"path '{path}' (resolved: {resolved}) must stay within workspace_root: {self._workspace_root}"
            ) from exc
        if not relative.parts:
            raise ValueError(
                f"path '{path}' must resolve inside a session directory under workspace_root"
            )
        session_id = relative.parts[0]
        if not session_id:
            raise ValueError("failed to resolve session_id from path")
        return session_id

    def _runtime_for_path(self, path: str) -> LocalExecutionRuntime:
        return self.runtime_for_session(self._session_id_from_path(path))

    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: Mapping[str, str] | None = None,
    ) -> ExecuteResult:
        return await self._runtime_for_path(cwd).run_command(
            command,
            cwd=cwd,
            timeout=timeout,
            env=env,
        )

    async def run_command_stream(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: Mapping[str, str] | None = None,
    ):
        async for chunk in self._runtime_for_path(cwd).run_command_stream(
            command,
            cwd=cwd,
            timeout=timeout,
            env=env,
        ):
            yield chunk

    async def run_background(
        self,
        command: str,
        *,
        cwd: str = ".",
        task_id: str | None = None,
        description: str = "",
        on_complete: Callable[[dict[str, object]], None] | None = None,
    ) -> str:
        return await self._runtime_for_path(cwd).run_background(
            command,
            cwd=cwd,
            task_id=task_id,
            description=description,
            on_complete=on_complete,
        )

    async def get_background_status(self, task_id: str) -> dict[str, Any] | None:
        for runtime in self._runtimes.values():
            status = await runtime.get_background_status(task_id)
            if status is not None:
                return status
        return None

    async def stop_background(self, task_id: str) -> str:
        for runtime in self._runtimes.values():
            status = await runtime.get_background_status(task_id)
            if status is None:
                continue
            return await runtime.stop_background(task_id)
        return f"Task '{task_id}' not found"

    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        return await self._runtime_for_path(path).read_file(path, offset=offset, limit=limit)

    async def write_file(self, path: str, content: str) -> WriteResult:
        return await self._runtime_for_path(path).write_file(path, content)

    async def edit_file(self, path: str, old: str, new: str) -> EditResult:
        return await self._runtime_for_path(path).edit_file(path, old, new)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        return await self._runtime_for_path(path).list_directory(path)

    async def grep(
        self,
        pattern: str,
        *,
        path: str = ".",
        include: str | None = None,
    ) -> list[GrepMatch]:
        return await self._runtime_for_path(path).grep(pattern, path=path, include=include)

    async def run_skill_tool(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any] | None = None,
    ) -> ToolResult:
        session_dir = injections.get("session_dir") if isinstance(injections, dict) else None
        if not isinstance(session_dir, str) or not session_dir:
            raise ValueError("run_skill_tool requires injections.session_dir")
        return await self._runtime_for_path(session_dir).run_skill_tool(
            skill_dir,
            tool_name,
            arguments,
            injections=injections,
        )
