"""Local execution runtime composed from sandbox/background/skill execution."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shlex
import shutil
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

from ..sandbox import DEFAULT_MAX_PIPE_CAPTURE_BYTES, Sandbox, SandboxProvider
from ..tool_host.file_ops import scrub_host_path

from .bg_registry import (
    COMPLETION_WAIT_SECONDS,
    BackgroundLimitExceeded,
    BgTaskRegistry,
)
from .bg_state import StopReason

logger = logging.getLogger(__name__)


def _path_exists(path: Path) -> bool:
    """宿主上探测容器内路径（如 /root/.agents/skills）可能因权限抛 OSError，按不存在处理。"""
    try:
        return path.exists()
    except OSError:
        return False


def _stage_runner_script(source: Path, dest: Path) -> None:
    """把 langchain_runner.py 放到容器可见的目录下（同步，调用方负责开线程）。"""
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, dest)


class LocalExecutionRuntime(ExecutionRuntime):
    """Combine command execution, filesystem access, and skill running.

    Owns a :class:`Sandbox` directly — ``SandboxManager`` has been merged
    into this class.
    """

    def __init__(
        self,
        workspace_root: Path,
        *,
        provider: SandboxProvider,
        runtime_state_root: Path | None = None,
        max_pipe_capture_bytes: int = DEFAULT_MAX_PIPE_CAPTURE_BYTES,
    ) -> None:
        del max_pipe_capture_bytes
        self._workspace_root = workspace_root.resolve()
        self._workspace_root.mkdir(parents=True, exist_ok=True)
        self._runtime_state_root = (
            runtime_state_root.resolve()
            if runtime_state_root is not None
            else (self._workspace_root / ".agent").resolve()
        )
        self._runtime_state_root.mkdir(parents=True, exist_ok=True)
        self._provider = provider
        self._sandbox = Sandbox(provider)
        from blade_agent.host.sandbox.daemon_provider import DaemonSandboxProvider

        if not isinstance(provider, DaemonSandboxProvider) and not self._sandbox.supports_deps_install():
            raise RuntimeError(
                "Docker sandbox provider is required for production execution; "
                "local execution fallback has been removed."
            )
        self._sandbox_background_manager = BgTaskRegistry(self._sandbox.provider)
        self._background_manager = _RuntimeBackgroundManager(self)

    @property
    def workspace_root(self) -> Path:
        return self._workspace_root

    @property
    def sandbox(self) -> Sandbox:
        return self._sandbox

    @property
    def background_manager(self) -> _RuntimeBackgroundManager:
        return self._background_manager

    def rebind_workspace(self, root: Path, workspace_path: str) -> None:
        """Update cwd identity while retaining the sandbox and BgBash tracker."""
        resolved = root.resolve()
        resolved.mkdir(parents=True, exist_ok=True)
        rebind = getattr(self._provider, "rebind_workspace", None)
        if not callable(rebind):
            raise RuntimeError("当前运行环境不支持切换工作目录")
        rebind(resolved, workspace_path)
        self._workspace_root = resolved

    def runtime_path(self, host_path: Path) -> str:
        """Return the path visible to commands in this session runtime."""
        return self._container_path(host_path)

    def background_manager_for_session(self, session_id: str) -> _RuntimeBackgroundManager:
        del session_id
        return self._background_manager

    def drop_session(self, session_id: str) -> None:
        del session_id

    async def drop_session_async(self, session_id: str) -> None:
        unconfirmed = await self.stop_all_backgrounds()
        if unconfirmed:
            # Do not silently drop these. Their control directories still hold
            # the identity and stop request needed to recognise the process, and
            # they are deliberately left on disk rather than deleted with the
            # session.
            logger.warning(
                "session %s dropped with %d background task(s) whose stop was not "
                "confirmed; control state retained: %s",
                session_id,
                len(unconfirmed),
                [item.get("reason") for item in unconfirmed],
            )
        await self._sandbox.stop()

    async def _restore_host_workspace_ownership(self) -> None:
        provider = self._sandbox.provider
        containers = getattr(provider, "_containers", None)
        if not containers:
            return

        container_workspace = self._sandbox.container_session_dir
        targets = [container_workspace]
        if not bool(getattr(provider, "_is_persistent", False)):
            targets.append("/root")

        uid = os.getuid()
        gid = os.getgid()
        quoted_targets = " ".join(shlex.quote(target) for target in targets)
        result = await self._sandbox.execute(
            f"chown -R {uid}:{gid} -- {quoted_targets}",
            cwd=container_workspace,
            timeout=30,
        )
        if result.exit_code not in (0, None):
            logger.warning(
                "恢复 session 工作区所有权失败，后续删除可能失败: exit=%s output=%s",
                result.exit_code,
                result.output.strip(),
            )

    def _command_env(self, env: Mapping[str, str] | None) -> dict[str, str]:
        from ..sandbox.daemon_provider import DaemonSandboxProvider

        values = dict(env or {})
        if not isinstance(self._provider, DaemonSandboxProvider):
            # The logical Workspace, not the command's possibly nested cwd.
            # Re-evaluated after Folder moves; background jobs keep their snapshot.
            values["SESSION_DIR"] = self._sandbox.container_session_dir
        return values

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
            env=self._command_env(env),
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
            env=self._command_env(env),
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
        owner: str | None = None,
        env: Mapping[str, str] | None = None,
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

        # Budgets are a platform invariant; which task to stop is the agent's call.
        # Checked twice on purpose: the count and the launch are not atomic, so
        # two sessions sharing one container could both pass a pre-check. The
        # second check runs once this task's control directory exists, which is
        # what makes it visible to everyone else's count.
        await self._sandbox_background_manager.check_admission()

        await self._sandbox.start_background(
            bg_id,
            command,
            cwd=cwd,
            run_nonce=uuid.uuid4().hex,
            description=description,
            owner=owner,
            env=self._command_env(env),
        )
        # The registry poller is what notices completion, but the callback is
        # still the only immediate path to `bg:tasks_completed` and the agent
        # wake-up. A task that outlives its parent run — the user stops the
        # foreground chat, the command keeps going — has nothing else to
        # announce it until the next unrelated interaction.
        if on_complete is not None:
            self._sandbox_background_manager.watch(bg_id, on_complete)
        self._sandbox_background_manager.register(bg_id)
        try:
            await self._sandbox_background_manager.check_admission(exclude=bg_id)
        except BackgroundLimitExceeded:
            # Lost the race. Roll this one back rather than let the container
            # quietly exceed the limit it is supposed to enforce.
            await self._sandbox_background_manager.stop(
                bg_id, reason=StopReason.SESSION_TEARDOWN
            )
            raise
        return bg_id

    async def get_background_status(self, task_id: str) -> dict[str, Any] | None:
        return await self._sandbox_background_manager.get_status(task_id)

    async def stop_background(self, task_id: str) -> str:
        result = await self._sandbox_background_manager.stop(task_id)
        return str(result.get("message") or "")

    async def stop_all_backgrounds(self) -> list[dict[str, Any]]:
        """Stop everything and report what could not be confirmed.

        The caller must not treat this as fire-and-forget: session deletion
        removes the control directory, and with it the identity and stop request
        that are the only way to recognise a surviving process later. Anything
        still unconfirmed is returned so deletion can keep its directory.
        """
        results = await self._sandbox_background_manager.stop_all()
        await self._sandbox_background_manager.aclose()
        return [result for result in results if not result.get("ok")]

    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        return await self._sandbox.read(path, offset=offset, limit=limit)

    async def read_file_bytes(self, path: str, *, max_bytes: int | None = None) -> bytes:
        return await self._sandbox.read_bytes(path, max_bytes=max_bytes)

    async def write_file(self, path: str, content: str) -> WriteResult:
        return await self._sandbox.write(path, content)

    async def write_file_confined(
        self,
        path: str,
        content: str,
        *,
        root: str,
    ) -> WriteResult:
        return await self._sandbox.write_confined(path, content, root=root)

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

    async def run_skill_tool(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any] | None = None,
        env: Mapping[str, str] | None = None,
    ) -> ToolResult:
        # 容器全局技能（/root/.agents/skills）只存在于容器内，宿主上探测
        # 该路径在 Linux 上还可能因 /root 无权限抛 PermissionError，整体跳过预检
        if not self._is_container_global_skill_dir(skill_dir):
            tool_path = self._host_tool_path(skill_dir)
            if not tool_path.exists():
                display_tool_path = str(tool_path)
                scrubbed_tool_path = scrub_host_path(
                    display_tool_path,
                    str(self.workspace_root),
                )
                display_tool_path = (
                    tool_path.name
                    if scrubbed_tool_path == display_tool_path
                    else scrubbed_tool_path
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
        return await self._run_skill_in_docker(
            skill_dir, tool_name, arguments,
            injections=injections,
            sandbox_type=sandbox_type,
            user_env=user_env,
        )

    @staticmethod
    def _is_container_global_skill_dir(skill_dir: Path) -> bool:
        skill_dir_posix = skill_dir.as_posix()
        return skill_dir_posix == "/root/.agents/skills" or skill_dir_posix.startswith(
            "/root/.agents/skills/"
        )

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

        # 将 runner 脚本复制到 workspace（容器可见）。每次技能工具调用都会走到，
        # 建目录 + 复制一起放线程池，不要摊回事件循环。
        runner_dir = self._runtime_state_root / "runner"
        host_runner = Path(__file__).with_name("langchain_runner.py")
        dest_runner = runner_dir / "langchain_runner.py"
        await asyncio.to_thread(_stage_runner_script, host_runner, dest_runner)

        # session_dir 注入使用容器内路径
        injections["session_dir"] = container_session_dir
        host_skill_state_dir = Path(
            str(
                injections.get("skill_state_dir")
                or (session_dir / ".agents" / "skills" / skill_dir.name)
            )
        ).resolve()
        host_skill_state_dir.mkdir(parents=True, exist_ok=True)
        container_skill_state_dir = self._container_path(host_skill_state_dir)
        injections["skill_state_dir"] = container_skill_state_dir

        request_path, result_path = self._write_request(
            session_dir=self._runtime_state_root,
            skill_dir=skill_dir,
            tool_path=container_tool_path,
            tool_name=tool_name,
            arguments=arguments,
            injections=injections,
        )

        # 计算容器内的 request/result/runner 路径
        container_runner = self._container_path(dest_runner)
        container_request = self._container_path(request_path)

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
        from ..sandbox.docker import SKILLS_MOUNT_PATH

        # 全局 skill：md_path 本就是容器路径 /root/.agents/skills/<name>，
        # 直接作为容器内目录返回（宿主不可见，不参与 resolve/relative_to）。
        skill_dir_posix = skill_dir.as_posix()
        if skill_dir_posix == "/root/.agents/skills" or skill_dir_posix.startswith(
            "/root/.agents/skills/"
        ):
            return "container", skill_dir_posix

        skill_dir_resolved = skill_dir.resolve()
        workspace_root = self.workspace_root.resolve()

        if skill_dir_resolved.is_relative_to(self._runtime_state_root):
            return "session", self._container_path(skill_dir_resolved)

        # session skill: workspace/.agents/skills/<name>/
        agent_skills = workspace_root / ".agents" / "skills"
        try:
            rel = skill_dir_resolved.relative_to(agent_skills)
            return "session", f"{self._sandbox.container_session_dir}/.agents/skills/{rel}"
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

    def _container_path(self, host_path: Path) -> str:
        """Map a host path under Workspace or user Home to its runtime path."""
        resolved = host_path.resolve()
        container_session_dir = self._sandbox.container_session_dir
        if resolved.is_relative_to(self._runtime_state_root):
            runtime_state_path = getattr(
                self._sandbox.provider,
                "runtime_state_path",
                None,
            )
            if callable(runtime_state_path):
                return str(
                    runtime_state_path(
                        resolved.relative_to(self._runtime_state_root)
                    )
                )
        if container_session_dir == str(self.workspace_root):
            return str(resolved)
        if resolved.is_relative_to(self.workspace_root):
            rel = resolved.relative_to(self.workspace_root)
            return f"{container_session_dir}/{rel.as_posix()}"
        user_home = getattr(self._provider, "_user_home_host_path", None)
        if isinstance(user_home, Path) and resolved.is_relative_to(user_home.resolve()):
            rel = resolved.relative_to(user_home.resolve())
            return f"/root/{rel.as_posix()}"
        return str(resolved)

    def container_tool_path(self, skill_dir: Path) -> str:
        """根据 skill 来源返回容器可见的工具入口路径。"""
        _, container_skill_dir = self.container_skill_location(skill_dir)
        if _path_exists(skill_dir / "tools.py"):
            return f"{container_skill_dir}/tools.py"
        if _path_exists(skill_dir / "tools" / "__init__.py"):
            return f"{container_skill_dir}/tools/__init__.py"
        return f"{container_skill_dir}/tools.py"

    def _container_tool_path(self, skill_dir: Path) -> str:
        """兼容旧调用点，转发到公开 helper。"""
        return self.container_tool_path(skill_dir)

    def _host_tool_path(self, skill_dir: Path) -> Path:
        if _path_exists(skill_dir / "tools.py"):
            return skill_dir / "tools.py"
        if _path_exists(skill_dir / "tools" / "__init__.py"):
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
        """将 request JSON 写入 runtime state，返回 (request_path, result_path)。"""
        request_dir = session_dir / "runner"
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

    def _next_bg_id(self) -> str:
        return f"bg-{uuid.uuid4().hex[:8]}"


class _RuntimeBackgroundManager:
    """Thin async facade over the registry for Engine-level callers."""

    def __init__(self, runtime: LocalExecutionRuntime) -> None:
        self._runtime = runtime

    @property
    def _registry(self) -> BgTaskRegistry:
        return self._runtime._sandbox_background_manager

    async def run(
        self,
        command: str,
        *,
        cwd: str | None = None,
        description: str | None = None,
        owner: str | None = None,
        timeout: float | None = None,
        env: dict[str, str] | None = None,
    ) -> str:
        del timeout, env
        return await self._runtime.run_background(
            command,
            cwd=cwd or ".",
            description=description or "",
            owner=owner,
        )

    async def get_status(self, task_id: str) -> dict[str, object] | None:
        return await self._registry.get_status(task_id)

    def get_output(self, task_id: str, *, tail: int | None = None) -> str | None:
        return self._registry.get_output(task_id, tail=tail)

    def take_agent_notifications(self) -> list[dict[str, object]]:
        return self._registry.take_agent_notifications()

    def mark_notified(self, task_id: str) -> None:
        self._registry.mark_notified(task_id)

    def unmark_notified(self, task_id: str) -> None:
        self._registry.unmark_notified(task_id)

    async def list_tasks(self) -> list[dict[str, object]]:
        return await self._registry.list_tasks()

    async def has_running(self) -> bool:
        return await self._registry.has_running()

    async def wait_for_completion(
        self, *, timeout: float = COMPLETION_WAIT_SECONDS
    ) -> bool:
        # Must stay bounded. Passing None through here would make the registry's
        # asyncio.wait_for unbounded, so one stuck background command would hold
        # the whole run open and never emit chat:end.
        return await self._registry.wait_for_completion(timeout=timeout)

    async def stop(self, task_id: str) -> dict[str, object]:
        return await self._registry.stop(task_id)

    async def stop_all(self) -> None:
        await self._registry.stop_all(reason=StopReason.SESSION_TEARDOWN)

    async def stop_owned_by(self, owner: str) -> None:
        await self._registry.stop_owned_by(owner)

