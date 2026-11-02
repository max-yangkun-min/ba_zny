"""通过 BSS gRPC 管理沙盒，供 BA 的执行、文件、浏览器和后台任务调用。"""

from __future__ import annotations

import asyncio
import logging
import re

import grpc
import shlex
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from pathlib import Path

from blade_agent.core.protocols.execution import ExecuteResult, LsEntry

from ._blade_sandbox_client import BladeSandboxGrpcClient
from ._builtin_skill_push import (
    _build_tar,
    _builtin_fingerprint,
    push_builtin_skills_if_needed,
)
from .browser_state import BrowserdDormant, BrowserdEndpoint
from .mobiled import MobiledDormant, MobiledEndpoint
from .component_assets import resolve_mobiled_binary  # noqa: F401  (phone tests patch this resolver)
from .blocking_io import sandbox_support_to_thread
from .component_assets import normalize_port_bindings
from ._grpc_mobiled import GrpcMobiledController
from ._grpc_background import GrpcBackgroundController
from ._grpc_cli_assets import ensure_sandbox_cli_assets
from ._grpc_assets import prepare_optional
from ._grpc_deps import GrpcDepsController
from .protocol import SandboxExecChunk
from .cluster_route import SandboxRoute
from ..skills.builtin_source import builtin_skills_root

logger = logging.getLogger(__name__)

_SANDBOX_ROOT = "/root"

# POSIX 环境变量名规则。校验后交给 Docker Exec 的原生 Env 参数，避免把令牌
# 拼进 shell 命令文本并暴露在进程参数中。
_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def _mobiled_host_port_of(resp: object) -> int:
    """Read ``mobiled_host_port`` off the BSS response.

    The field is owned by blade-sandbox-service and may not be present in the
    generated bindings yet; reading it defensively lets this side ship before the
    service rolls out, with phone preview unavailable rather than broken.
    """
    return int(getattr(resp, "mobiled_host_port", 0) or 0)


def _capability_transport_of(resp: object) -> str:
    """Component ownership comes from the inspected instance, never port==0."""
    transport = getattr(resp, "capability_transport", "") or ""
    if transport != "unix-v1":
        raise RuntimeError(
            "BSS instance requires Unix runtime maintenance; update the node and migrate its sandbox without resetting user files"
        )
    return transport


def _validate_env_keys(env: Mapping[str, str] | None) -> None:
    if not env:
        return
    for key in env:
        if not _ENV_KEY_RE.fullmatch(key):
            raise ValueError(f"非法环境变量名: {key!r}")


class SandboxServiceProvider:
    """实现 SandboxProvider + StreamingProvider 协议。"""

    def __init__(
        self,
        client: BladeSandboxGrpcClient,
        *,
        user_id: str,
        sandbox_user_id: str | None = None,
        port_bindings_resolver: Callable[[], Sequence[object]] | None = None,
        adb_keypair_resolver: Callable[[], tuple[str, str] | None] | None = None,
        image_tag: str = "",
        sandbox_type: str = "",
        temporary_task_id: str = "",
        session_id: str = "",
        session_skill_root: Path | None = None,
        workspace_root: Path | None = None,
        workspace_path: str = "",
        user_home_host_path: Path | None = None,
        service_publish_lock_path: Path | None = None,
        route: SandboxRoute | None = None,
    ) -> None:
        self._client = client
        self._route = route
        self._user_id = user_id
        self._sandbox_user_id = sandbox_user_id or user_id
        self._port_bindings_resolver = port_bindings_resolver
        self._image_tag = image_tag
        self._sandbox_type = sandbox_type
        self._temporary_task_id = temporary_task_id
        self._session_id = session_id
        self._session_skill_root = session_skill_root
        self._service_publish_lock_path = service_publish_lock_path
        self._workspace_root = workspace_root or Path(_SANDBOX_ROOT)
        self._user_home_host_path = user_home_host_path
        self.CONTAINER_SESSION_DIR = workspace_path or _SANDBOX_ROOT
        self.remote_filesystem = True
        self._session_skill_fingerprint: str | None = None
        self._session_skill_lock = asyncio.Lock()
        self._container_id: str | None = None
        self._temporary_container_id: str | None = None
        self._container_ids: dict[str, str] = {}
        self._prepared_port_bindings: dict[str, tuple[tuple[int, int], ...]] = {}
        self._workspace_ready_path: str | None = None
        self._ensure_lock = asyncio.Lock()
        self._runtime_architecture: str | None = None
        self._mobiled_host_port: int = 0
        self._adb_keypair_resolver = adb_keypair_resolver
        self._mobiled = GrpcMobiledController(self)
        self._deps = GrpcDepsController(self)
        self._background = GrpcBackgroundController(self)

    def binding_is_current(self) -> bool:
        if self._route is None:
            return True
        from .cluster_route import binding_is_current

        return binding_is_current(self._sandbox_user_id, self._route)

    @property
    def runner_route(self) -> dict[str, str | int]:
        """Return the exact node that prepared this container, without resolving again."""
        binding: dict[str, str | int] = dict(self._client.runner_route)
        if self._route is not None:
            binding.update(
                nodeId=self._route.node_id,
                generation=self._route.generation,
                panelEndpoint=self._route.panel_endpoint,
                publishHost=self._route.publish_host,
            )
        return binding

    @property
    def id(self) -> str:
        return self._container_id or f"blade-sandbox-pending-{self._user_id}"

    @property
    def mobiled_host_port(self) -> int:
        return self._mobiled_host_port

    def _adb_keypair(self) -> tuple[str, str] | None:
        """沙盒 adb 对手机认证用的密钥对，由调用方（engine）注入。

        沙盒是实现不了这件事的：它不知道是哪个用户，也就不该自己攒一把 key。
        没注入就返回 None，_grpc_mobiled 会跳过下发、让 adb 自己生成临时的一把。
        """
        resolved = getattr(self, "_adb_keypair_resolver", None)
        if resolved is None:
            return None
        try:
            return resolved()
        except Exception:  # noqa: BLE001 - 拿不到 key 不该阻断沙盒启动
            logger.warning("读取 adb 密钥对失败，跳过下发", exc_info=True)
            return None

    @property
    def root(self) -> Path:
        return self._workspace_root

    def runtime_state_path(self, relative: Path) -> str:
        """Map BA's session runtime files to the user's BSS-mounted HOME."""
        if not self._session_id or relative.is_absolute() or ".." in relative.parts:
            raise ValueError("invalid session runtime path")
        base = Path(_SANDBOX_ROOT) / ".blade" / "runtime" / self._session_id
        return str(base / relative)

    def rebind_workspace(self, root: Path, workspace_path: str) -> None:
        self._workspace_root = root
        self.CONTAINER_SESSION_DIR = workspace_path
        self._workspace_ready_path = None

    async def _ensure_workspace(self, container_id: str) -> None:
        path = self.CONTAINER_SESSION_DIR
        if (
            not self._session_id
            or path == _SANDBOX_ROOT
            or self._workspace_ready_path == path
        ):
            return
        await self._client.file_mkdir(container_id, path)
        self._workspace_ready_path = path

    async def _ensure_container(
        self, sandbox_type: str = "", *, force: bool = False, refresh: bool = False
    ) -> str:
        """Ensure the assigned BSS instance is usable for warmup and tool calls.

        Force refreshes the local binding; component readiness and recovery are
        owned by the node. No local Docker client or component process is used.
        """
        target_type = sandbox_type or self._sandbox_type or "default"
        await prepare_optional("session skills", self.sync_session_skills)
        async with self._ensure_lock:
            previous_id = self._container_ids.get(target_type)
            if previous_id is None or force:
                await prepare_optional("builtin skills", self.publish_assets)
            bindings = (
                normalize_port_bindings(
                    await sandbox_support_to_thread(self._port_bindings_resolver)
                )
                if self._port_bindings_resolver is not None and target_type == "default"
                else ()
            )
            if any(
                host_port != container_port for host_port, container_port in bindings
            ):
                raise ValueError(
                    "BSS development ports require matching host and sandbox ports"
                )
            resp = None
            if previous_id and not (force or refresh) and self._prepared_port_bindings.get(target_type) == tuple(bindings):
                existing = await self._lookup_container(expected_container_id=previous_id)
                if existing is not None:
                    if existing.container_id != previous_id:
                        raise RuntimeError("Prepared sandbox identity changed; prepare the environment again")
                    if existing.status == "running":
                        resp = existing
                    elif existing.status != "created":
                        raise RuntimeError("Invalid read-only sandbox state")
            if resp is None and self._temporary_task_id:
                resp = await self._client.ensure_temporary(
                    user_id=self._sandbox_user_id,
                    task_id=self._temporary_task_id,
                    image_tag=self._image_tag,
                )
            elif resp is None:
                resp = await self._client.ensure_running(
                    user_id=self._sandbox_user_id,
                    image_tag=self._image_tag,
                    sandbox_type=target_type,
                    **(
                        {"app_ports": [host_port for host_port, _ in bindings]}
                        if bindings
                        else {}
                    ),
                )
            container_id = resp.container_id
            if not container_id:
                raise RuntimeError("BSS did not return a sandbox identity")
            self._prepared_port_bindings[target_type] = tuple(bindings)
            if self._temporary_task_id:
                self._temporary_container_id = container_id
            architecture = getattr(resp, "runtime_architecture", "")
            self._runtime_architecture = architecture if architecture in ("amd64", "arm64") else None
            changed = container_id != previous_id or force
            if not changed:
                await self._ensure_workspace(container_id)
                if target_type == "default":
                    await self._mobiled.ensure_alive(
                        container_id, sandbox_type=target_type, force=force
                    )
                self._container_ids[target_type] = container_id
                if target_type == "default":
                    self._container_id = container_id
                    self._mobiled_host_port = _mobiled_host_port_of(resp)
                return container_id
            try:
                self._workspace_ready_path = None
                await self._ensure_workspace(container_id)
                await prepare_optional("business CLIs", lambda: ensure_sandbox_cli_assets(self, container_id))
                await self._mobiled.ensure(container_id, sandbox_type=target_type)
            except Exception:
                self._container_ids.pop(target_type, None)
                if target_type == "default":
                    self._container_id = None
                    self._mobiled_host_port = 0
                self._workspace_ready_path = None
                raise
            self._container_ids[target_type] = container_id
            if target_type == "default":
                self._container_id = container_id
                self._mobiled_host_port = _mobiled_host_port_of(resp)
            return container_id

    async def publish_assets(self) -> None:
        """Publish service-owned bind sources without creating or starting a container."""
        builtin_dir = await sandbox_support_to_thread(builtin_skills_root)
        if builtin_dir is not None:
            await push_builtin_skills_if_needed(
                self._client, builtin_dir, self._service_publish_lock_path
            )

    async def sync_session_skills(self) -> None:
        """Publish changed session files before returning their sandbox paths."""
        root = self._session_skill_root
        if not self._session_id or root is None or not root.is_dir():
            return
        async with self._session_skill_lock:
            fingerprint = await sandbox_support_to_thread(_builtin_fingerprint, root)
            if fingerprint == self._session_skill_fingerprint:
                return
            reconcile = await self._client.reconcile_session_skills(
                self._sandbox_user_id, self._session_id, fingerprint
            )
            if reconcile.needs_push:
                tar_data = await sandbox_support_to_thread(_build_tar, root)
                await self._client.push_session_skills(
                    self._sandbox_user_id, self._session_id, tar_data, fingerprint
                )
            self._session_skill_fingerprint = fingerprint

    async def _lookup_container(self, *, expected_container_id: str = ""):
        identity = {"user_id": self._sandbox_user_id}
        if self._temporary_task_id:
            identity["task_id"] = self._temporary_task_id
        elif not expected_container_id:
            identity["sandbox_type"] = self._sandbox_type or "default"
        if expected_container_id:
            identity["expected_container_id"] = expected_container_id
        try:
            return await self._client.lookup(**identity)
        except grpc.RpcError as exc:
            if exc.code() == grpc.StatusCode.NOT_FOUND:
                return None
            raise

    async def resolve_browserd_endpoint(self) -> BrowserdEndpoint | None:
        """Resolve an existing browser without waking a user's cloud computer."""
        if self._temporary_task_id or self._sandbox_type not in ("", "default"):
            # The mirror belongs to the persistent default instance. A temporary
            # provider must not query/return that instance on its task's behalf.
            return None
        state = await self._lookup_container()
        if state is None or state.status != "running":
            raise BrowserdDormant()
        _capability_transport_of(state)
        return BrowserdEndpoint(container_id=state.container_id)

    async def resolve_mobiled_endpoint(self) -> MobiledEndpoint | None:
        """Resolve the phone tunnel service of a running sandbox, without waking it."""
        state = await self._lookup_container()
        if state is None or state.status != "running":
            raise MobiledDormant()
        # 端口从 lookup 的返回值取，跟 browserd 一样。self._mobiled_host_port 只在
        # EnsureRunning 发现容器换代时才更新，复用已有容器的路径上永远是 0——
        # 用它会让"沙盒一直在跑"变成"手机隧道端口未发布"。
        return await self._mobiled.resolve_endpoint(
            state.container_id, _mobiled_host_port_of(state)
        )

    async def probe_existing_container(
        self,
        command: str,
        *,
        cwd: str,
        env: Mapping[str, str] | None = None,
    ) -> tuple[str, ExecuteResult | None]:
        """Observe listeners without starting a stopped or missing sandbox."""
        try:
            state = await self._lookup_container()
            if state is None or state.status != "running":
                return "stopped", None
            result = await self._exec_on(
                state.container_id, command, cwd=cwd, timeout=10, env=env
            )
            return "running", result
        except Exception:
            logger.debug("existing BSS sandbox probe failed", exc_info=True)
            return "unknown", None

    async def disconnect(self) -> None:
        """warmup 收尾调用的清理钩子。真机测出来之前这里写成 no-op 是错的：
        `_build_sandbox_service_provider` 每次调用都新建一份专属的
        BladeSandboxGrpcClient，不是跨 provider 共享同一个 channel——warmup 用的这个
        provider 后面不会再被用到（真正执行工具调用走 `_create_sandbox_provider`
        另建的、session 生命周期内缓存复用的那一份），no-op 会导致每个 session 的
        warmup 都泄漏一个再也用不到、却永远不关闭的 gRPC channel。
        """
        await self._client.close()

    @staticmethod
    def _wrap_shell(
        command: str, *, cwd: str, env: Mapping[str, str] | None
    ) -> list[str]:
        """Create a remote working directory before exec; preserve explicit env."""
        _validate_env_keys(env)
        script = f"mkdir -p {shlex.quote(cwd)} && cd {shlex.quote(cwd)} && {command}"
        return ["/bin/sh", "-c", script]

    @staticmethod
    def _daemon_command(command: str, *, cwd: str) -> str:
        """daemon 的 execute_command 原生支持 cwd/env，不需要像 _wrap_shell 那样手动
        export；但它不会自动建目录（真机测出来的：cwd 不存在时 fork/exec 直接失败，
        报错还很误导人，长得像"bash 本身找不到"）。所以真正传给沙盒执行器的
        cwd 固定用 _SANDBOX_ROOT（保证存在），mkdir+cd 挪进 command 字符串里自己做，
        不占用额外一次 RPC——多打一次 mkdir 请求就等于把刚省下来的这点延迟又搭进去了。
        """
        return f"mkdir -p {shlex.quote(cwd)} && cd {shlex.quote(cwd)} && {command}"

    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> ExecuteResult:
        container_id = await self._ensure_container(sandbox_type)
        return await self._exec_on(
            container_id, command, cwd=cwd, timeout=timeout, env=env
        )

    async def _exec_on(
        self,
        container_id: str,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
    ) -> ExecuteResult:
        """跟 execute_command 一样的两级执行逻辑，但拿 container_id 做参数、不经
        _ensure_container()——内置业务 CLI 与手机能力需要在 _ensure_container()
        内部（已经确定 container_id、还没返回）就跑命令，走 execute_command 会
        在 _ensure_container 还没解出 container_id 时重入死循环。
        """
        daemon_command = self._daemon_command(command, cwd=cwd)
        daemon_env = env
        if env is not None and "PATH" in env:
            daemon_env = {**env, "BLADE_INTERNAL_EXEC_PATH": env["PATH"]}
            daemon_command = (
                'export PATH="$BLADE_INTERNAL_EXEC_PATH"; '
                "unset BLADE_INTERNAL_EXEC_PATH; " + daemon_command
            )
        resp = await self._client.run_command(
            container_id,
            daemon_command,
            cwd=_SANDBOX_ROOT,
            timeout=timeout,
            env=daemon_env,
        )
        if resp.daemon_available:
            return ExecuteResult(
                output=resp.output, exit_code=resp.exit_code, timed_out=resp.timed_out
            )
        return await self._execute_command_via_start_attach(
            container_id, command, cwd=cwd, timeout=timeout, env=env
        )

    async def _execute_command_via_start_attach(
        self,
        container_id: str,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None,
    ) -> ExecuteResult:
        """Use BSS Start/Attach when its file-daemon command path is unavailable."""
        cmd = self._wrap_shell(command, cwd=cwd, env=env)
        exec_id = await self._client.exec_start(
            container_id, cmd, terminal=False, env=env
        )

        output = bytearray()
        exit_code = 1
        timed_out = False
        finished = False
        try:
            async with asyncio.timeout(timeout):
                async for chunk in self._client.exec_attach(exec_id):
                    output.extend(chunk.stdout)
                    output.extend(chunk.stderr)
                    if chunk.closed:
                        exit_code = chunk.exit_code
                        finished = True
                        break
        except TimeoutError:
            timed_out = True
        finally:
            if not finished:
                try:
                    await self._client.exec_signal(exec_id, "SIGKILL")
                except Exception:
                    logger.warning(
                        "sandbox exec_signal(SIGKILL) 失败，命令可能仍在容器里运行: exec_id=%s",
                        exec_id,
                        exc_info=True,
                    )

        return ExecuteResult(
            output=output.decode("utf-8", errors="replace"),
            exit_code=exit_code,
            timed_out=timed_out,
        )

    async def execute_stream(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> AsyncIterator[SandboxExecChunk]:
        container_id = await self._ensure_container(sandbox_type)
        resp = await self._client.run_command(
            container_id,
            self._daemon_command(command, cwd=cwd),
            cwd=_SANDBOX_ROOT,
            timeout=timeout,
            env=env,
        )
        if resp.daemon_available:
            if resp.output:
                yield SandboxExecChunk(kind="stdout", data=resp.output)
            yield SandboxExecChunk(
                kind="end", exit_code=resp.exit_code, timed_out=resp.timed_out
            )
            return

        cmd = self._wrap_shell(command, cwd=cwd, env=env)
        exec_id = await self._client.exec_start(
            container_id, cmd, terminal=False, env=env
        )

        finished = False
        try:
            async with asyncio.timeout(timeout):
                async for chunk in self._client.exec_attach(exec_id):
                    if chunk.stdout:
                        yield SandboxExecChunk(
                            kind="stdout",
                            data=chunk.stdout.decode("utf-8", errors="replace"),
                        )
                    if chunk.stderr:
                        yield SandboxExecChunk(
                            kind="stderr",
                            data=chunk.stderr.decode("utf-8", errors="replace"),
                        )
                    if chunk.closed:
                        finished = True
                        yield SandboxExecChunk(kind="end", exit_code=chunk.exit_code)
                        return
        except TimeoutError:
            yield SandboxExecChunk(kind="end", exit_code=1, timed_out=True)
        finally:
            # 同 _execute_command_via_start_attach：不只是 TimeoutError，调用方任务被
            # 取消（比如用户点了"停止"，asyncio 生成器被 aclose）时也要真的杀掉容器里
            # 的进程——这里不能再 yield（GeneratorExit 期间 yield 会被 Python 直接
            # 拒绝），只能 await，跟原版 docker_exec.py 的 finally 块用法一致。
            if not finished:
                try:
                    await self._client.exec_signal(exec_id, "SIGKILL")
                except Exception:
                    logger.warning(
                        "sandbox exec_signal(SIGKILL) 失败，命令可能仍在容器里运行: exec_id=%s",
                        exec_id,
                        exc_info=True,
                    )

    async def read_file(self, path: str) -> str:
        container_id = await self._ensure_container()
        data = await self._client.file_read(container_id, self._file_path(path))
        return data.decode("utf-8", errors="replace")

    async def read_file_bytes(
        self, path: str, *, max_bytes: int | None = None
    ) -> bytes:
        container_id = await self._ensure_container()
        return await self._client.file_read(
            container_id, self._file_path(path), max_bytes=max_bytes
        )

    async def write_file(self, path: str, content: str) -> None:
        container_id = await self._ensure_container()
        await self._client.file_write(
            container_id, self._file_path(path), content.encode("utf-8")
        )

    def _file_path(self, path: str) -> str:
        return (
            path
            if path.startswith("/")
            else str(Path(self.CONTAINER_SESSION_DIR) / path)
        )

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        container_id = await self._ensure_container()
        resolved = self._file_path(path)
        entries = await self._client.file_list(container_id, resolved)
        return [
            LsEntry(name=e.name, is_dir=e.is_dir, size=e.size_bytes) for e in entries
        ]

    async def install_requirements(
        self,
        *,
        cache_key: str,
        sandbox_type: str = "default",
        requirements_path: str | None = None,
        pyproject_path: str | None = None,
        inline_packages: list[str] | None = None,
    ) -> None:
        """DepsInstallProvider 协议实现——真机复现过的故障：这个方法一直不存在，
        `isinstance(provider, DepsInstallProvider)` 检查落空，任何触发依赖安装的
        流程直接 NotImplementedError（sandbox.py），不是降级，是硬崩溃。
        """
        await self._deps.install_requirements(
            cache_key=cache_key,
            sandbox_type=sandbox_type,
            requirements_path=requirements_path,
            pyproject_path=pyproject_path,
            inline_packages=inline_packages,
        )

    def background_host_root(self) -> Path:
        return self._background.host_root()

    def _background_logical_path(self, bg_id: str) -> str:
        return self._background.logical_path(bg_id)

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
    ) -> None:
        await self._background.start(
            bg_id,
            command,
            cwd=cwd,
            run_nonce=run_nonce,
            description=description,
            owner=owner,
            env=env,
            sandbox_type=sandbox_type,
        )

    async def probe_background_identities(
        self,
        specs: Mapping[int, str],
        *,
        sandbox_type: str = "default",
    ) -> dict[int, object]:
        return await self._background.probe(specs, sandbox_type=sandbox_type)

    async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str:
        return await self._background.read_log(bg_id, tail=tail)

    async def read_baked_agents_md(self) -> str | None:
        return None

    def cold_agents_md(self) -> str | None:
        """BSS instruction discovery reads the authoritative shared HOME, not exec."""
        return None

    def cached_agents_md(self) -> str | None:
        return None

    async def start(self) -> None:
        # Explicit warmup rechecks lifecycle policy; ordinary calls only inspect
        # the exact prepared instance and never follow an unverified replacement.
        await self._ensure_container(refresh=True)

    async def stop(self) -> None:
        if self._temporary_task_id:
            if self._temporary_container_id:
                await self._client.remove_temporary(
                    user_id=self._sandbox_user_id,
                    task_id=self._temporary_task_id,
                    expected_container_id=self._temporary_container_id,
                )
            self._container_id = None
            self._temporary_container_id = None
            self._container_ids.clear()
            self._prepared_port_bindings.clear()
            self._workspace_ready_path = None
            await self._client.close()
            return
        return

    async def stop_existing_temporary(self) -> None:
        """Recover a task's cleanup identity under the session delete writer.

        Normal stop deliberately never discovers replacements. Session deletion
        can run on a different worker, so it reads the existing task instance
        without creating one, then removes only that observed container ID.
        """
        if not self._temporary_task_id:
            raise RuntimeError("Temporary task identity required for cleanup")
        async with self._ensure_lock:
            if self._temporary_container_id is None:
                existing = await self._lookup_container()
                if existing is not None:
                    if not existing.container_id:
                        raise RuntimeError("BSS did not return a cleanup identity")
                    self._temporary_container_id = existing.container_id
            await self.stop()

    async def reset(self, *, confirmed: bool) -> bool:
        resp = await self._client.reset(
            self._sandbox_user_id, confirmed=confirmed, sandbox_type=self._sandbox_type
        )
        if resp.success:
            self._container_id = None
            self._container_ids.clear()
            self._prepared_port_bindings.clear()
        return resp.success

    async def restart(self) -> bool:
        resp = await self._client.restart(
            self._sandbox_user_id, sandbox_type=self._sandbox_type
        )
        if resp.success:
            self._container_id = None
            self._container_ids.clear()
            self._prepared_port_bindings.clear()
        return resp.success

    async def upgrade(self, target_image_tag: str) -> bool:
        resp = await self._client.upgrade(
            self._sandbox_user_id, target_image_tag, sandbox_type=self._sandbox_type
        )
        if resp.success:
            self._container_id = None
            self._container_ids.clear()
            self._prepared_port_bindings.clear()
        return resp.success
