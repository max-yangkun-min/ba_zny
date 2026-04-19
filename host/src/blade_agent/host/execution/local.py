"""Local execution runtime composed from sandbox/background/skill execution."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shlex
import shutil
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

from ..sandbox import LocalSandboxProvider, Sandbox, SandboxProvider

from .background import BackgroundManager

logger = logging.getLogger(__name__)


class LocalExecutionRuntime(ExecutionRuntime):
    """Combine command execution, filesystem access, and skill running.

    Owns a :class:`Sandbox` directly — ``SandboxManager`` has been merged
    into this class.
    """

    def __init__(
        self,
        workspace_root: Path,
        *,
        provider: SandboxProvider | None = None,
        background_manager: BackgroundManager | None = None,
    ) -> None:
        self._workspace_root = workspace_root.resolve()
        self._workspace_root.mkdir(parents=True, exist_ok=True)
        self._sandbox = Sandbox(
            provider or LocalSandboxProvider(self._workspace_root),
        )
        self._background_manager = background_manager or BackgroundManager()

    @property
    def workspace_root(self) -> Path:
        return self._workspace_root

    @property
    def sandbox(self) -> Sandbox:
        return self._sandbox

    @property
    def background_manager(self) -> BackgroundManager:
        return self._background_manager

    def background_manager_for_session(self, session_id: str) -> BackgroundManager:
        del session_id
        return self._background_manager

    def drop_session(self, session_id: str) -> None:
        del session_id

    async def drop_session_async(self, session_id: str) -> None:
        del session_id
        await self._sandbox.stop()

    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: Mapping[str, str] | None = None,
    ) -> ExecuteResult:
        return await self._sandbox.execute(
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
        async for chunk in self._sandbox.execute_stream(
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
        include: str | None = None,
    ) -> list[GrepMatch]:
        matches = await self._sandbox.grep(pattern, path=path, fixed_string=True)
        if include is None:
            return matches
        return [match for match in matches if include in match.path]

    @property
    def _is_docker_mode(self) -> bool:
        return self._sandbox.supports_deps_install()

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

        injections = dict(injections or {})
        sandbox_type = injections.pop("_sandbox_type", "default")

        if self._is_docker_mode:
            return await self._run_skill_in_docker(
                skill_dir, tool_name, arguments,
                injections=injections,
                sandbox_type=sandbox_type,
            )
        return await self._run_skill_local(
            skill_dir, tool_name, arguments,
            injections=injections,
        )

    async def _run_skill_local(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any],
    ) -> ToolResult:
        """本地模式：宿主进程内直接 subprocess 执行 runner。"""
        # 始终使用 workspace_root 作为 runner 的工作目录和 request 文件存放位置。
        # 覆盖 injections["session_dir"] 为 workspace_root，确保 skill 的
        # InjectedToolArg 拿到的是稳定的 session 根目录，而非 context.cwd。
        session_dir = self.workspace_root
        injections["session_dir"] = str(session_dir)
        skill_state_dir = Path(
            str(
                injections.get("skill_state_dir")
                or (session_dir / ".agent" / "skills" / skill_dir.name)
            )
        ).resolve()
        skill_state_dir.mkdir(parents=True, exist_ok=True)
        injections["skill_state_dir"] = str(skill_state_dir)

        request_path, result_path = self._write_request(
            session_dir=session_dir,
            skill_dir=skill_dir,
            tool_path=str(skill_dir / "tools.py"),
            tool_name=tool_name,
            arguments=arguments,
            injections=injections,
        )

        runner_path = Path(__file__).with_name("langchain_runner.py")
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            str(runner_path),
            str(request_path),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=str(session_dir),
            env={
                **dict(os.environ),
                "SESSION_DIR": str(session_dir),
                "SKILL_STATE_DIR": str(skill_state_dir),
            },
        )
        stdout, stderr = await process.communicate()
        return self._collect_result(request_path, result_path, stdout, stderr, process.returncode)

    async def _run_skill_in_docker(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any],
        sandbox_type: str,
    ) -> ToolResult:
        """Docker 模式：通过 sandbox.execute() 在容器内运行 runner。"""
        sandbox = self._sandbox
        session_dir = self.workspace_root
        container_session_dir = sandbox.container_session_dir

        # 容器内 tool_path：区分 builtin skill 和 session skill
        container_tool_path = self.container_tool_path(skill_dir)

        # 将 runner 脚本复制到 workspace（容器可见）
        runner_dir = session_dir / ".agent" / "runner"
        runner_dir.mkdir(parents=True, exist_ok=True)
        host_runner = Path(__file__).with_name("langchain_runner.py")
        dest_runner = runner_dir / "langchain_runner.py"
        shutil.copy2(host_runner, dest_runner)

        # session_dir 注入使用容器内路径
        injections["session_dir"] = container_session_dir
        host_skill_state_dir = Path(
            str(
                injections.get("skill_state_dir")
                or (session_dir / ".agent" / "skills" / skill_dir.name)
            )
        ).resolve()
        host_skill_state_dir.mkdir(parents=True, exist_ok=True)
        try:
            state_rel = host_skill_state_dir.relative_to(session_dir.resolve())
        except ValueError as exc:
            raise ValueError(
                f"skill_state_dir must stay within session workspace: {host_skill_state_dir}"
            ) from exc
        container_skill_state_dir = f"{container_session_dir}/{state_rel.as_posix()}"
        injections["skill_state_dir"] = container_skill_state_dir

        request_path, result_path = self._write_request(
            session_dir=session_dir,
            skill_dir=skill_dir,
            tool_path=container_tool_path,
            tool_name=tool_name,
            arguments=arguments,
            injections=injections,
        )

        # 计算容器内的 request/result/runner 路径
        container_runner = f"{container_session_dir}/.agent/runner/langchain_runner.py"
        container_request = f"{container_session_dir}/.agent/runner/{request_path.name}"

        cmd = f"python3 {shlex.quote(container_runner)} {shlex.quote(container_request)}"
        logger.debug("Docker skill exec: sandbox_type=%s, cmd=%s", sandbox_type, cmd)

        exec_result = await sandbox.execute(
            cmd,
            cwd=".",
            timeout=120,
            env={
                "SESSION_DIR": container_session_dir,
                "SKILL_STATE_DIR": container_skill_state_dir,
            },
            sandbox_type=sandbox_type,
        )

        return self._collect_result(
            request_path, result_path,
            exec_result.output.encode("utf-8") if exec_result.output else b"",
            b"",
            exec_result.exit_code,
        )

    def container_skill_location(self, skill_dir: Path) -> tuple[str, str]:
        """返回 (source_root, 容器内 skill 目录)。"""
        from ..sandbox.docker import SKILLS_MOUNT_PATH, WORKSPACE_MOUNT_PATH

        skill_dir_resolved = skill_dir.resolve()
        workspace_root = self.workspace_root.resolve()

        # session skill: workspace/.agent/skills/<name>/
        agent_skills = workspace_root / ".agent" / "skills"
        try:
            rel = skill_dir_resolved.relative_to(agent_skills)
            return "session", f"{WORKSPACE_MOUNT_PATH}/.agent/skills/{rel}"
        except ValueError:
            pass

        # builtin skill: 使用 /opt/blade/skills/<dir_name>/tools.py
        return "builtin", f"{SKILLS_MOUNT_PATH}/{skill_dir.name}"

    def container_tool_path(self, skill_dir: Path) -> str:
        """根据 skill 来源返回容器可见的 tools.py 路径。"""
        _, container_skill_dir = self.container_skill_location(skill_dir)
        return f"{container_skill_dir}/tools.py"

    def _container_tool_path(self, skill_dir: Path) -> str:
        """兼容旧调用点，转发到公开 helper。"""
        return self.container_tool_path(skill_dir)

    def _write_request(
        self,
        *,
        session_dir: Path,
        skill_dir: Path,
        tool_path: str,
        tool_name: str,
        arguments: dict[str, Any],
        injections: dict[str, Any],
    ) -> tuple[Path, Path]:
        """将 request JSON 写入 workspace，返回 (request_path, result_path)。"""
        request_dir = session_dir / ".agent" / "runner"
        request_dir.mkdir(parents=True, exist_ok=True)
        safe_name = skill_dir.name.replace(" ", "_")
        request_path = request_dir / f"{safe_name}-{uuid.uuid4().hex[:8]}.json"
        request_path.write_text(
            json.dumps(
                {
                    "action": "invoke",
                    "tool_path": tool_path,
                    "tool_name": tool_name,
                    "arguments": arguments,
                    "injections": injections,
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        result_path = Path(f"{request_path}.result.json")
        return request_path, result_path

    def _collect_result(
        self,
        request_path: Path,
        result_path: Path,
        stdout: bytes,
        stderr: bytes,
        returncode: int | None,
    ) -> ToolResult:
        """从 result JSON 收集执行结果，清理临时文件。"""
        try:
            if not result_path.exists():
                output = (stderr or stdout).decode("utf-8", errors="replace")
                return ToolResult(output=output, is_error=returncode != 0)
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
