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
from ._blade_cli_push import push_blade_cli_if_needed
from ._builtin_skill_push import _build_tar, _builtin_fingerprint, push_builtin_skills_if_needed
from ._docker_browserd import BrowserdDormant, BrowserdEndpoint
from ._docker_mobiled import MobiledDormant, MobiledEndpoint
from ._docker_provider_utils import resolve_blade_cli_binary, resolve_mobiled_binary  # noqa: F401  (tests monkeypatch both through this module)
from ._docker_threads import sandbox_support_to_thread
from ._docker_helpers import normalize_port_bindings
from ._grpc_browserd import GrpcBrowserdController
from ._grpc_mobiled import GrpcMobiledController
from ._grpc_background import GrpcBackgroundController
from ._grpc_cli_assets import ensure_sandbox_cli_assets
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
        self._container_ids: dict[str, str] = {}
        self._workspace_ready_path: str | None = None
        self._ensure_lock = asyncio.Lock()
        self._browserd_host_port: int = 0
        self._runtime_architecture: str | None = None
        self._mobiled_host_port: int = 0
        self._adb_keypair_resolver = adb_keypair_resolver
        self._browserd = GrpcBrowserdController(self)
        self._mobiled = GrpcMobiledController(self)
        self._deps = GrpcDepsController(self)
        self._background = GrpcBackgroundController(self)

    def binding_is_current(self) -> bool:
        if self._route is None:
            return True
        from .cluster_route import resolve_sandbox_route

        return resolve_sandbox_route(self._sandbox_user_id) == self._route

    @property
    def runner_route(self) -> dict[str, str | int]:
        """Return the exact node that prepared this container, without resolving again."""
        binding: dict[str, str | int] = dict(self._client.runner_route)
        if self._route is not None:
            binding.update(nodeId=self._route.node_id, generation=self._route.generation,
                           panelEndpoint=self._route.panel_endpoint,
                           publishHost=self._route.publish_host)
        return binding

    @property
    def id(self) -> str:
        return self._container_id or f"blade-sandbox-pending-{self._user_id}"

    @property
    def browserd_host_port(self) -> int:
        return self._browserd_host_port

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
        if not self._session_id or path == _SANDBOX_ROOT or self._workspace_ready_path == path:
            return
        await self._client.file_mkdir(container_id, path)
        self._workspace_ready_path = path

    async def _ensure_container(
        self, sandbox_type: str = "", *, force: bool = False
    ) -> str:
        """调用方是 _engine_runtime.py 的 warmup_user_sandbox，按 DockerSandboxProvider
        的私有方法签名直接调用（不是走 SandboxProvider Protocol——那个 Protocol 本来
        就没定义这个方法），所以这里签名要跟它对齐，否则 warmup 走这条 provider 会在
        真实调用时炸 TypeError（这个不匹配之前只有 fake-client 单测覆盖过
        execute_command 等 Protocol 方法，没人真的调过 warmup 路径，所以一直没暴露）。

        ``force`` 在 DockerSandboxProvider 里是"绕开 browserd 探活 TTL 缓存"的语义，
        这里没有 browserd/TTL 缓存这类东西可绕——EnsureRunning 本身在 blade-sandbox
        那边就是幂等的健康检查，所以 force 只做一件事：清掉本地缓存的 container_id，
        强制再问一次远端，不去信任可能过期的本地缓存。
        """
        target_type = sandbox_type or self._sandbox_type or "default"
        await self.sync_session_skills()
        async with self._ensure_lock:
            previous_id = self._container_ids.get(target_type)
            if previous_id is None or force:
                await self.publish_assets()
            bindings = (
                normalize_port_bindings(
                    await sandbox_support_to_thread(self._port_bindings_resolver)
                )
                if self._port_bindings_resolver is not None and target_type == "default"
                else ()
            )
            if any(host_port != container_port for host_port, container_port in bindings):
                raise ValueError("BSS development ports require matching host and sandbox ports")
            if self._temporary_task_id:
                resp = await self._client.ensure_temporary(
                    user_id=self._sandbox_user_id,
                    task_id=self._temporary_task_id,
                    image_tag=self._image_tag,
                )
            else:
                resp = await self._client.ensure_running(
                    user_id=self._sandbox_user_id,
                    image_tag=self._image_tag,
                    sandbox_type=target_type,
                    **({"app_ports": [host_port for host_port, _ in bindings]} if bindings else {}),
                )
            container_id = resp.container_id
            changed = container_id != previous_id or force
            if not changed:
                await self._ensure_workspace(container_id)
                if target_type == "default":
                    await self._browserd.ensure_alive(
                        container_id, sandbox_type=target_type, force=force
                    )
                    await self._mobiled.ensure_alive(
                        container_id, sandbox_type=target_type, force=force
                    )
                else:
                    await self._browserd.ensure_alive(container_id, sandbox_type=target_type, force=force)
                self._container_ids[target_type] = container_id
                if target_type == "default":
                    self._container_id = container_id
                    self._browserd_host_port = resp.browserd_host_port
                    self._mobiled_host_port = _mobiled_host_port_of(resp)
                return container_id
            try:
                self._workspace_ready_path = None
                await self._ensure_workspace(container_id)
                await ensure_sandbox_cli_assets(self, container_id)
                await self._browserd.ensure(container_id, sandbox_type=target_type)
                await self._mobiled.ensure(container_id, sandbox_type=target_type)
            except Exception:
                self._container_ids.pop(target_type, None)
                if target_type == "default":
                    self._container_id = None
                    self._browserd_host_port = 0
                    self._mobiled_host_port = 0
                self._workspace_ready_path = None
                raise
            self._container_ids[target_type] = container_id
            if target_type == "default":
                self._container_id = container_id
                self._browserd_host_port = resp.browserd_host_port
                self._mobiled_host_port = _mobiled_host_port_of(resp)
            return container_id

    async def publish_assets(self) -> None:
        """Publish service-owned bind sources without creating or starting a container."""
        builtin_dir = await sandbox_support_to_thread(builtin_skills_root)
        if builtin_dir is not None:
            await push_builtin_skills_if_needed(
                self._client, builtin_dir, self._service_publish_lock_path
            )
        binary = await sandbox_support_to_thread(resolve_blade_cli_binary)
        if binary is not None:
            self._runtime_architecture = await push_blade_cli_if_needed(
                self._client, binary, self._service_publish_lock_path,
                known_architecture=self._runtime_architecture,
            )
            if not self._runtime_architecture:
                raise RuntimeError("BSS destination runtime architecture is unavailable; retry preparation")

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

    async def _lookup_container(self):
        try:
            return await self._client.lookup(
                user_id=self._sandbox_user_id, sandbox_type=self._sandbox_type or "default"
            )
        except grpc.RpcError as exc:
            if exc.code() == grpc.StatusCode.NOT_FOUND:
                return None
            raise

    async def resolve_browserd_endpoint(self) -> BrowserdEndpoint | None:
        """Resolve an existing browser without waking a user's cloud computer."""
        state = await self._lookup_container()
        if state is None or state.status != "running":
            raise BrowserdDormant()
        return await self._browserd.resolve_endpoint(state.container_id, state.browserd_host_port)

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
        self, command: str, *, cwd: str, env: Mapping[str, str] | None = None,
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
    def _wrap_shell(command: str, *, cwd: str, env: Mapping[str, str] | None) -> list[str]:
        """Start 的 cwd 仍需用 shell 切换；env 由 Docker Exec 原生传递。

        先 mkdir -p 再 cd：DockerSandboxProvider 那边 cwd 总是存在，因为它是本机
        bind-mount，session 工作目录在 host 侧已经建好；这里跨机器换成了远端命名
        volume，容器刚 EnsureRunning 出来时压根没有 session 子目录这一层，不主动建
        会直接 cd 失败、exit_code=2、命令根本没跑（真机测出来的，不是纸上分析）。
        """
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
        return await self._exec_on(container_id, command, cwd=cwd, timeout=timeout, env=env)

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
        _ensure_container()——GrpcBrowserdController 需要在 _ensure_container()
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
        """没配 file-daemon（或 daemon 当前连不上）时的兜底——走 Start+Attach 的
        docker exec 原生路径，跟 DockerSandboxProvider 没配 daemon 时的行为一致。
        """
        cmd = self._wrap_shell(command, cwd=cwd, env=env)
        exec_id = await self._client.exec_start(container_id, cmd, terminal=False, env=env)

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
        exec_id = await self._client.exec_start(container_id, cmd, terminal=False, env=env)

        finished = False
        try:
            async with asyncio.timeout(timeout):
                async for chunk in self._client.exec_attach(exec_id):
                    if chunk.stdout:
                        yield SandboxExecChunk(kind="stdout", data=chunk.stdout.decode("utf-8", errors="replace"))
                    if chunk.stderr:
                        yield SandboxExecChunk(kind="stderr", data=chunk.stderr.decode("utf-8", errors="replace"))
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

    async def read_file_bytes(self, path: str, *, max_bytes: int | None = None) -> bytes:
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
        return path if path.startswith("/") else str(Path(self.CONTAINER_SESSION_DIR) / path)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        container_id = await self._ensure_container()
        resolved = self._file_path(path)
        entries = await self._client.file_list(container_id, resolved)
        return [LsEntry(name=e.name, is_dir=e.is_dir, size=e.size_bytes) for e in entries]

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
        self, bg_id: str, command: str, *, cwd: str, run_nonce: str,
        description: str = "", owner: str | None = None,
        env: Mapping[str, str] | None = None, sandbox_type: str = "default",
    ) -> None:
        await self._background.start(
            bg_id, command, cwd=cwd, run_nonce=run_nonce,
            description=description, owner=owner, env=env,
            sandbox_type=sandbox_type,
        )

    async def probe_background_identities(
        self, specs: Mapping[int, str], *, sandbox_type: str = "default",
    ) -> dict[int, object]:
        return await self._background.probe(specs, sandbox_type=sandbox_type)

    async def signal_background_group(
        self, pgid: int, *, sig: str = "TERM", sandbox_type: str = "default",
    ) -> bool:
        return await self._background.signal(pgid, sig=sig, sandbox_type=sandbox_type)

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
        await self._ensure_container()

    async def stop(self) -> None:
        if self._temporary_task_id:
            await self._client.remove_temporary(
                user_id=self._sandbox_user_id,
                task_id=self._temporary_task_id,
            )
            self._container_id = None
            self._container_ids.clear()
            self._workspace_ready_path = None
            await self._client.close()
            return
        return


    async def reset(self, *, confirmed: bool) -> bool:
        resp = await self._client.reset(self._sandbox_user_id, confirmed=confirmed, sandbox_type=self._sandbox_type)
        if resp.success:
            self._container_id = None
            self._container_ids.clear()
        return resp.success

    async def restart(self) -> bool:
        resp = await self._client.restart(self._sandbox_user_id, sandbox_type=self._sandbox_type)
        if resp.success:
            self._container_id = None
            self._container_ids.clear()
        return resp.success

    async def upgrade(self, target_image_tag: str) -> bool:
        resp = await self._client.upgrade(self._sandbox_user_id, target_image_tag, sandbox_type=self._sandbox_type)
        if resp.success:
            self._container_id = None
            self._container_ids.clear()
        return resp.success
