"""Local execution runtime composed from sandbox/background/skill execution."""

from __future__ import annotations

import asyncio
import json
import sys
import uuid
from collections.abc import AsyncIterator, Callable, Mapping
from pathlib import Path
from typing import Any

from blade_agent.core.protocols.execution import (
    EditResult,
    ExecutionRuntime,
    ExecChunk,
    ExecuteResult,
    GrepMatch,
    LsEntry,
    ReadResult,
    WriteResult,
)
from blade_agent.core.runtime.types import ToolResult

from .background import BackgroundManager
from .sandbox_mgr import SandboxManager


class LocalExecutionRuntime(ExecutionRuntime):
    """Combine command execution, filesystem access, and skill running."""

    def __init__(
        self,
        sandbox_manager: SandboxManager,
        *,
        background_manager: BackgroundManager | None = None,
    ) -> None:
        self._sandbox_manager = sandbox_manager
        self._background_manager = background_manager or BackgroundManager()

    @property
    def workspace_root(self) -> Path:
        return self._sandbox_manager.workspace_root

    @property
    def sandbox_manager(self) -> SandboxManager:
        return self._sandbox_manager

    @property
    def background_manager(self) -> BackgroundManager:
        return self._background_manager

    def background_manager_for_session(self, session_id: str) -> BackgroundManager:
        del session_id
        return self._background_manager

    def drop_session(self, session_id: str) -> None:
        del session_id

    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: Mapping[str, str] | None = None,
    ) -> ExecuteResult:
        return await self._sandbox_manager.run_command(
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
    ) -> AsyncIterator[ExecChunk]:
        async for chunk in self._sandbox_manager.run_command_stream(
            command,
            cwd=cwd,
            timeout=timeout,
            env=env,
        ):
            yield ExecChunk(
                kind=chunk.kind if chunk.kind in {"stdout", "stderr", "end"} else "stdout",
                data=chunk.data,
                exit_code=chunk.exit_code,
                timed_out=chunk.timed_out,
            )

    async def run_background(
        self,
        command: str,
        *,
        cwd: str = ".",
        task_id: str | None = None,
        description: str = "",
        on_complete: Callable[[dict[str, object]], None] | None = None,
    ) -> str:
        workdir = str(self._resolve_background_cwd(cwd))
        return await self._background_manager.run(
            command,
            description=description,
            cwd=workdir,
            task_id=task_id,
            on_complete=on_complete,
        )

    async def get_background_status(self, task_id: str) -> dict[str, Any] | None:
        return self._background_manager.get_status(task_id)

    async def stop_background(self, task_id: str) -> str:
        return await self._background_manager.stop(task_id)

    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        return await self._sandbox_manager.read_file(path, offset=offset, limit=limit)

    async def write_file(self, path: str, content: str) -> WriteResult:
        return await self._sandbox_manager.write_file(path, content)

    async def edit_file(self, path: str, old: str, new: str) -> EditResult:
        return await self._sandbox_manager.edit_file(path, old, new)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        return await self._sandbox_manager.list_directory(path)

    async def grep(
        self,
        pattern: str,
        *,
        path: str = ".",
        include: str | None = None,
    ) -> list[GrepMatch]:
        matches = await self._sandbox_manager.grep(pattern, path=path, fixed_string=True)
        if include is None:
            return matches
        return [match for match in matches if include in match.path]

    async def run_skill_tool(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any] | None = None,
    ) -> ToolResult:
        tool_path = skill_dir / "tools.py"
        if not tool_path.exists():
            return ToolResult(
                output=json.dumps(
                    {"error": f"Tool file not found: {tool_path}"},
                    ensure_ascii=False,
                ),
                is_error=True,
            )

        session_dir = self.workspace_root
        if isinstance(injections, dict):
            injected_session_dir = injections.get("session_dir")
            if isinstance(injected_session_dir, str) and injected_session_dir:
                resolved_session_dir = Path(injected_session_dir).resolve()
                try:
                    resolved_session_dir.relative_to(self.workspace_root)
                except ValueError:
                    return ToolResult(
                        output=json.dumps(
                            {"error": "session_dir 必须位于当前工作区内"},
                            ensure_ascii=False,
                        ),
                        is_error=True,
                    )
                session_dir = resolved_session_dir

        request_dir = session_dir / ".agent" / "runner"
        request_dir.mkdir(parents=True, exist_ok=True)
        request_path = request_dir / f"{skill_dir.name}-{uuid.uuid4().hex[:8]}.json"
        request_path.write_text(
            json.dumps(
                {
                    "action": "invoke",
                    "tool_path": str(tool_path),
                    "tool_name": tool_name,
                    "arguments": arguments,
                    "injections": injections or {},
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        result_path = Path(f"{request_path}.result.json")
        runner_path = Path(__file__).with_name("langchain_runner.py")
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            str(runner_path),
            str(request_path),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=str(session_dir),
        )
        stdout, stderr = await process.communicate()
        try:
            if not result_path.exists():
                output = (stderr or stdout).decode("utf-8", errors="replace")
                return ToolResult(output=output, is_error=process.returncode != 0)
            payload = json.loads(result_path.read_text(encoding="utf-8"))
            if payload.get("status") == "ok":
                result = payload.get("result", "")
                if isinstance(result, str):
                    return ToolResult(output=result)
                return ToolResult(output=json.dumps(result, ensure_ascii=False, default=str))
            return ToolResult(
                output=json.dumps(payload, ensure_ascii=False, default=str),
                is_error=True,
            )
        finally:
            for path in (request_path, result_path):
                try:
                    path.unlink()
                except FileNotFoundError:
                    pass

    def _resolve_background_cwd(self, cwd: str) -> Path:
        candidate = Path(cwd)
        resolved = (
            candidate.resolve()
            if candidate.is_absolute()
            else (self.workspace_root / candidate).resolve()
        )
        try:
            resolved.relative_to(self.workspace_root)
        except ValueError as exc:
            raise ValueError("cwd must stay within workspace_root") from exc
        return resolved
