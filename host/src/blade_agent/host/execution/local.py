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
from blade_agent.host.sandbox._background_ids import validate_background_id
from blade_agent.host.sandbox.protocol import BackgroundProvider

from ..sandbox import DEFAULT_MAX_PIPE_CAPTURE_BYTES, LocalSandboxProvider, Sandbox, SandboxProvider
from ..tool_host.file_ops import scrub_host_path

from .background import BackgroundManager
from .sandbox_bg import SandboxBgTracker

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
        max_pipe_capture_bytes: int = DEFAULT_MAX_PIPE_CAPTURE_BYTES,
    ) -> None:
        self._workspace_root = workspace_root.resolve()
        self._workspace_root.mkdir(parents=True, exist_ok=True)
        self._provider = provider
        self._sandbox = Sandbox(
            provider
            or LocalSandboxProvider(
                self._workspace_root,
                max_pipe_capture_bytes=max_pipe_capture_bytes,
            ),
        )
        self._host_background_manager = background_manager or BackgroundManager()
        self._sandbox_background_manager = SandboxBgTracker(self._sandbox, emit_event=None)
        self._background_manager = _RuntimeBackgroundManager(self)
        self._bg_counter = 0
        self._bg_backends: dict[str, str] = {}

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
        self._background_manager.stop_all()

    async def drop_session_async(self, session_id: str) -> None:
        del session_id
        await self.stop_all_backgrounds()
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
        # Internal callers may still provide task_id; BgBash intentionally does not expose it.
        # 必须校验格式以防"/tmp/x" 或 "../" 等路径穿越破坏 .agent/bg_tasks 边界。
        if isinstance(task_id, str) and task_id.strip():
            try:
                bg_id = validate_background_id(task_id)
            except ValueError as exc:
                raise ValueError(f"invalid task_id: {exc}") from exc
        else:
            bg_id = self._next_bg_id()
        if self._uses_sandbox_background():
            await self._sandbox.start_background(bg_id, command, cwd=cwd)
            self._sandbox_background_manager.register(
                bg_id,
                command,
                description,
                on_complete,
            )
            self._bg_backends[bg_id] = "sandbox"
            return bg_id

        workdir = str(self._resolve_background_cwd(cwd))
        await self._host_background_manager.run(
            command,
            description=description,
            cwd=workdir,
            task_id=bg_id,
            log_path=self._background_log_path(bg_id),
            on_complete=on_complete,
        )
        self._bg_backends[bg_id] = "host"
        return bg_id

    async def get_background_status(self, task_id: str) -> dict[str, Any] | None:
        return self._background_manager.get_status(task_id)

    async def stop_background(self, task_id: str) -> str:
        return await self._background_manager.stop(task_id)

    async def stop_all_backgrounds(self) -> None:
        self._host_background_manager.stop_all()
        await self._sandbox_background_manager.stop_all_async()

    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        return await self._sandbox.read(path, offset=offset, limit=limit)

    async def read_file_bytes(self, path: str) -> bytes:
        return await self._sandbox.read_bytes(path)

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
        env: Mapping[str, str] | None = None,
    ) -> ToolResult:
        tool_path = self._host_tool_path(skill_dir)
        if not tool_path.exists():
            display_tool_path = str(tool_path)
            if self._is_docker_mode:
                scrubbed_tool_path = scrub_host_path(
                    display_tool_path,
                    str(self.workspace_root),
                )
                display_tool_path = (
                    tool_path.name if scrubbed_tool_path == display_tool_path else scrubbed_tool_path
                )
            return ToolResult(
                output=json.dumps(
                    {"error": f"Tool file not found: {display_tool_path}"},
                    ensure_ascii=False,
                ),
                is_error=True,
            )

        injections = dict(injections or {})
        sandbox_type = injections.pop("_sandbox_type", "default")

        user_env = {str(k): str(v) for k, v in dict(env or {}).items()}

        if self._is_docker_mode:
            return await self._run_skill_in_docker(
                skill_dir, tool_name, arguments,
                injections=injections,
                sandbox_type=sandbox_type,
                user_env=user_env,
            )
        return await self._run_skill_local(
            skill_dir, tool_name, arguments,
            injections=injections,
            user_env=user_env,
        )

    async def _run_skill_local(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any],
        user_env: dict[str, str],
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
            tool_path=str(self._host_tool_path(skill_dir)),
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
                # 用户 env 先写，控制变量后写，确保 SESSION_DIR/SKILL_STATE_DIR 不被覆盖。
                **dict(os.environ),
                **user_env,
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
        user_env: dict[str, str],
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
                # 容器不继承宿主 os.environ，用户 env 必须显式注入；
                # 用户 env 先写，控制变量后写，确保控制变量不被覆盖。
                **user_env,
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
        from ..paths import to_display_cwd
        from ..sandbox.docker import SKILLS_MOUNT_PATH

        skill_dir_resolved = skill_dir.resolve()
        workspace_root = self.workspace_root.resolve()

        # session skill: workspace/.agent/skills/<name>/
        agent_skills = workspace_root / ".agent" / "skills"
        try:
            rel = skill_dir_resolved.relative_to(agent_skills)
            container_workspace = (
                self._sandbox.container_session_dir
                if self._is_docker_mode
                else to_display_cwd(workspace_root)
            )
            return "session", f"{container_workspace}/.agent/skills/{rel}"
        except ValueError:
            pass

        # builtin/source skill: prepare_sandbox_skill_mount mirrors source
        # skills under the provider skills root as /opt/blade/skills/<relative-skill-path>/.
        skills_root = getattr(self._provider, "_skills_root", None)
        if isinstance(skills_root, Path):
            try:
                rel = skill_dir_resolved.relative_to(skills_root.resolve())
                return "builtin", f"{SKILLS_MOUNT_PATH}/{rel.as_posix()}"
            except ValueError:
                pass
        return "builtin", f"{SKILLS_MOUNT_PATH}/{skill_dir.parent.name}/{skill_dir.name}"

    def container_tool_path(self, skill_dir: Path) -> str:
        """根据 skill 来源返回容器可见的工具入口路径。"""
        _, container_skill_dir = self.container_skill_location(skill_dir)
        if (skill_dir / "tools.py").exists():
            return f"{container_skill_dir}/tools.py"
        if (skill_dir / "tools" / "__init__.py").exists():
            return f"{container_skill_dir}/tools/__init__.py"
        return f"{container_skill_dir}/tools.py"

    def _container_tool_path(self, skill_dir: Path) -> str:
        """兼容旧调用点，转发到公开 helper。"""
        return self.container_tool_path(skill_dir)

    def _host_tool_path(self, skill_dir: Path) -> Path:
        if (skill_dir / "tools.py").exists():
            return skill_dir / "tools.py"
        if (skill_dir / "tools" / "__init__.py").exists():
            return skill_dir / "tools" / "__init__.py"
        return skill_dir / "tools.py"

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

    def _next_bg_id(self) -> str:
        while True:
            self._bg_counter += 1
            task_id = f"BG{self._bg_counter:02d}"
            if task_id not in self._bg_backends:
                return task_id

    def _uses_sandbox_background(self) -> bool:
        provider = self._sandbox.provider
        return self._provider is not None and isinstance(provider, BackgroundProvider)

    def _background_log_path(self, bg_id: str) -> Path:
        return self.workspace_root / ".agent" / "bg_tasks" / bg_id / "combined.log"


class _RuntimeBackgroundManager:
    def __init__(self, runtime: LocalExecutionRuntime) -> None:
        self._runtime = runtime

    async def run(
        self,
        command: str,
        *,
        cwd: str | None = None,
        description: str | None = None,
        timeout: float | None = None,
        env: dict[str, str] | None = None,
    ) -> str:
        del timeout, env
        return await self._runtime.run_background(
            command,
            cwd=cwd or ".",
            description=description or "",
        )

    def _manager_for_task(self, task_id: str):
        backend = self._runtime._bg_backends.get(task_id)
        if backend == "sandbox":
            return self._runtime._sandbox_background_manager
        if backend == "host":
            return self._runtime._host_background_manager

        if self._runtime._sandbox_background_manager.get_status(task_id) is not None:
            self._runtime._bg_backends[task_id] = "sandbox"
            return self._runtime._sandbox_background_manager
        if self._runtime._host_background_manager.get_status(task_id) is not None:
            self._runtime._bg_backends[task_id] = "host"
            return self._runtime._host_background_manager
        return None

    def get_status(self, task_id: str) -> dict[str, object] | None:
        manager = self._manager_for_task(task_id)
        if manager is None:
            return None
        return manager.get_status(task_id)

    def get_output(self, task_id: str, *, tail: int | None = None) -> str | None:
        manager = self._manager_for_task(task_id)
        if manager is None:
            return None
        return manager.get_output(task_id, tail=tail)

    def drain_completed(self) -> list[dict[str, object]]:
        drained: list[dict[str, object]] = []
        drained.extend(self._runtime._host_background_manager.drain_completed())
        drained.extend(self._runtime._sandbox_background_manager.drain_completed())
        return drained

    def list_tasks(self) -> list[dict[str, object]]:
        tasks: list[dict[str, object]] = []
        for task_id in self._runtime._bg_backends:
            status = self.get_status(task_id)
            if status is not None:
                tasks.append(status)
        return tasks

    def has_running(self) -> bool:
        return (
            self._runtime._host_background_manager.has_running()
            or self._runtime._sandbox_background_manager.has_running()
        )

    async def stop(self, task_id: str) -> str:
        manager = self._manager_for_task(task_id)
        if manager is None:
            return f"Task '{task_id}' not found"
        return await manager.stop(task_id)

    def stop_all(self) -> None:
        self._runtime._host_background_manager.stop_all()
        self._runtime._sandbox_background_manager.stop_all()

    async def wait_for_completion(self, *, timeout: float | None = None) -> bool:
        # 不要 drain：drain 是消费操作，会清空队列并把 output 标为已读，
        # 破坏 wait_for_completion → drain_completed 的 producer/consumer
        # 协议。这里只探测是否已有完成项。
        if (
            self._runtime._host_background_manager._completed_queue
            or self._runtime._sandbox_background_manager.has_completed()
        ):
            return True

        host_waiter = self._runtime._host_background_manager.wait_for_completion(timeout=timeout)
        sandbox_waiter = self._runtime._sandbox_background_manager.wait_for_completion(
            timeout=timeout
        )
        done, pending = await asyncio.wait(
            {
                asyncio.create_task(host_waiter),
                asyncio.create_task(sandbox_waiter),
            },
            timeout=timeout,
            return_when=asyncio.FIRST_COMPLETED,
        )
        for task in pending:
            task.cancel()
        for task in done:
            if task.result():
                return True
        return False
