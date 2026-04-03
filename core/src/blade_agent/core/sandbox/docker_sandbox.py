"""Docker 容器沙盒，实现 SandboxProvider + StreamingProvider + InteractiveProvider + DepsInstallProvider。

每个实例对应一个 session，内部按 sandbox_type 管理多个容器。
"""

from __future__ import annotations

import asyncio
import logging
import math
import os
import shlex
import time
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Mapping

from .local_sandbox import LocalSandboxProvider
from .protocol import (
    ExecuteResult,
    InteractiveSession,
    LsEntry,
    SandboxExecChunk,
    SandboxInteractiveChunk,
)

if TYPE_CHECKING:
    import docker.models.containers

    from ..events import EventHandler

logger = logging.getLogger(__name__)

_to_thread = asyncio.to_thread

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

WORKSPACE_MOUNT_PATH = "/workspace"
SKILLS_MOUNT_PATH = "/opt/blade/skills"
CONTAINER_HOME = "/home/blade"
LABEL_SESSION = "blade.session_id"
LABEL_TYPE = "blade.sandbox_type"
LABEL_LAST_ACTIVE = "blade.last_active"
HEARTBEAT_FILE = "/tmp/.blade_last_active"


# ---------------------------------------------------------------------------
# 配置与错误
# ---------------------------------------------------------------------------


@dataclass
class SandboxConfig:
    """Docker 沙盒配置。"""

    image_prefix: str = "blade-sandbox"
    session_cleanup_timeout_sec: int = 1800
    orphan_grace_period_sec: int = 300
    env_passthrough_prefixes: list[str] = field(default_factory=lambda: [
        "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
        "http_proxy", "https_proxy", "no_proxy",
    ])


class SandboxError(Exception):
    """沙盒错误基类。"""


class SandboxCreateError(SandboxError):
    """容器创建失败。"""


class SandboxCommError(SandboxError):
    """Docker daemon 通信失败。"""


# ---------------------------------------------------------------------------
# DockerSandboxProvider
# ---------------------------------------------------------------------------


class DockerSandboxProvider:
    """Docker 容器沙盒 provider。

    实现 SandboxProvider / StreamingProvider / InteractiveProvider / DepsInstallProvider。
    文件 I/O 通过 bind mount 在宿主侧直接操作（委托 LocalSandboxProvider）。
    命令执行通过 docker exec 在容器内运行。
    """

    CONTAINER_SESSION_DIR: str = WORKSPACE_MOUNT_PATH

    def __init__(
        self,
        root: Path,
        *,
        image_prefix: str = "blade-sandbox",
        event_handler: EventHandler | None = None,
        session_id: str = "",
        skills_root: Path | None = None,
        max_output_bytes: int = 100 * 1024,
        config: SandboxConfig | None = None,
    ) -> None:
        self._root = root.resolve()
        self._root.mkdir(parents=True, exist_ok=True)
        self._image_prefix = image_prefix
        self.event_handler = event_handler
        self._session_id = session_id or f"session-{uuid.uuid4().hex[:12]}"
        self._skills_root = skills_root
        self._max_output_bytes = max_output_bytes
        self._config = config or SandboxConfig(image_prefix=image_prefix)
        self._id = f"docker-{uuid.uuid4().hex[:12]}"

        # 文件 I/O 委托
        self._local = LocalSandboxProvider(root=self._root, max_output_bytes=max_output_bytes)

        # 容器池
        self._containers: dict[str, docker.models.containers.Container] = {}
        self._container_locks: dict[str, asyncio.Lock] = {}
        self._container_ids: dict[str, str] = {}  # sandbox_type → 当前容器 id
        self._deps_installed: set[tuple[str, str, str]] = set()  # (container_id, sandbox_type, cache_key)
        self._background_tasks: set[asyncio.Task[Any]] = set()
        self._docker_client: Any = None

    # ------------------------------------------------------------------
    # Docker client（延迟初始化）
    # ------------------------------------------------------------------

    def _get_client(self) -> Any:
        if self._docker_client is None:
            try:
                import docker
                import docker.errors
            except ImportError as exc:
                raise SandboxCreateError(
                    "SANDBOX_ENABLED=true 需要 docker 包。"
                    "请安装: pip install blade-agent-core[sandbox]"
                ) from exc

            try:
                self._docker_client = docker.from_env()
            except docker.errors.DockerException as exc:
                raise SandboxCommError(f"无法连接 Docker daemon: {exc}") from exc
        return self._docker_client

    # ------------------------------------------------------------------
    # SandboxProvider Protocol
    # ------------------------------------------------------------------

    @property
    def id(self) -> str:
        return self._id

    @property
    def root(self) -> Path:
        return self._root

    async def read_file(self, path: str) -> str:
        return await self._local.read_file(path)

    async def write_file(self, path: str, content: str) -> None:
        await self._local.write_file(path, content)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        return await self._local.list_directory(path)

    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> ExecuteResult:
        """在容器中执行命令，消费 execute_stream 合并为 ExecuteResult。

        注意：delta 事件不在此层 emit，而是由 Sandbox.execute() 包装层
        在消费 execute_stream 时 emit（那里有 loop_name/tool_call_id 上下文）。
        """
        parts: list[str] = []
        total_bytes = 0
        truncated = False
        exit_code: int | None = None
        timed_out = False

        async for chunk in self.execute_stream(
            command, cwd=cwd, timeout=timeout, env=env, sandbox_type=sandbox_type,
        ):
            if chunk.kind in ("stdout", "stderr"):
                data = chunk.data
                if not truncated:
                    remaining = self._max_output_bytes - total_bytes
                    encoded = data.encode("utf-8", errors="replace")
                    if len(encoded) > remaining:
                        data = encoded[:remaining].decode("utf-8", errors="replace")
                        truncated = True
                    total_bytes += len(encoded)
                    parts.append(data)
            elif chunk.kind == "end":
                exit_code = chunk.exit_code
                timed_out = chunk.timed_out

        output = "".join(parts)
        if truncated:
            output += "\n... (truncated)"
        if timed_out and exit_code is None:
            exit_code = -1

        return ExecuteResult(
            output=output,
            exit_code=exit_code,
            truncated=truncated,
            timed_out=timed_out,
        )

    async def start(self) -> None:
        """Provider 级准备。不预创建容器，保持懒创建语义。"""
        # 懒创建：容器仅在首次 _ensure_container 时创建

    async def stop(self) -> None:
        """停止并移除该 session 的所有容器。

        先逐个删除容器，删除成功后才从状态中移除。
        删除失败的容器保留在 _containers 中，由 reap_orphans 兜底。
        """
        for sandbox_type in list(self._containers):
            container = self._containers[sandbox_type]
            try:
                await _to_thread(container.remove, force=True)
                logger.info(
                    "已停止容器: id=%s, session=%s, type=%s",
                    container.short_id, self._session_id, sandbox_type,
                )
                # 删除成功，清理该类型的状态
                del self._containers[sandbox_type]
                self._container_ids.pop(sandbox_type, None)
                self._container_locks.pop(sandbox_type, None)
                self._deps_installed = {
                    entry for entry in self._deps_installed
                    if entry[1] != sandbox_type
                }
            except Exception as exc:
                logger.warning(
                    "停止容器 %s 失败，保留跟踪以便 reap_orphans 兜底: %s",
                    container.short_id, exc,
                )

    # ------------------------------------------------------------------
    # 容器生命周期
    # ------------------------------------------------------------------

    async def _ensure_container(
        self, sandbox_type: str = "default",
    ) -> docker.models.containers.Container:
        """获取或创建指定类型的容器。per-type asyncio.Lock 保护。"""
        lock = self._container_locks.setdefault(sandbox_type, asyncio.Lock())
        async with lock:
            container = self._containers.get(sandbox_type)
            if container is not None and await self._is_healthy(container):
                return container

            if container is not None:
                # 容器不健康，清理后重建
                logger.warning(
                    "容器 %s (session=%s, type=%s) 不健康，重建",
                    container.short_id, self._session_id, sandbox_type,
                )
                try:
                    await _to_thread(container.remove, force=True)
                except Exception:
                    pass

            container = await self._create_container(sandbox_type)
            self._containers[sandbox_type] = container

            # 容器代际变化检测 → 清除旧依赖缓存
            container_id: str = container.id or container.short_id or ""
            previous_id = self._container_ids.get(sandbox_type)
            if previous_id is not None and previous_id != container_id:
                self._deps_installed = {
                    (cid, t, d)
                    for cid, t, d in self._deps_installed
                    if not (t == sandbox_type and cid != container_id)
                }
            self._container_ids[sandbox_type] = container_id

            from ..events import emit

            emit(
                self.event_handler,
                "sandbox:created",
                self._session_id,
                container_id=container.short_id,
                sandbox_type=sandbox_type,
                image=f"{self._image_prefix}:{sandbox_type}",
            )
            return container

    async def _create_container(
        self, sandbox_type: str,
    ) -> docker.models.containers.Container:
        """创建一个新的 Docker 容器。"""
        import docker.errors

        client = self._get_client()
        image = f"{self._image_prefix}:{sandbox_type}"

        # 路径安全检查
        workspace_str = self._safe_resolve(self._root, "workspace")
        volumes: dict[str, dict[str, str]] = {
            workspace_str: {"bind": WORKSPACE_MOUNT_PATH, "mode": "rw"},
        }
        if self._skills_root and self._skills_root.exists():
            skills_str = self._safe_resolve(self._skills_root, "skills_root")
            volumes[skills_str] = {"bind": SKILLS_MOUNT_PATH, "mode": "ro"}

        env = self._collect_env()

        try:
            container = await _to_thread(
                client.containers.run,
                image=image,
                detach=True,
                user="blade",
                volumes=volumes,
                working_dir=WORKSPACE_MOUNT_PATH,
                environment=env,
                labels={
                    LABEL_SESSION: self._session_id,
                    LABEL_TYPE: sandbox_type,
                    LABEL_LAST_ACTIVE: str(time.time()),
                },
                command="sleep infinity",
                network_mode="bridge",
            )
        except docker.errors.ImageNotFound:
            raise SandboxCreateError(
                f"沙盒镜像 '{image}' 不存在，请先构建: docker build -t {image} <dockerfile-path>"
            )
        except docker.errors.APIError as exc:
            raise SandboxCreateError(
                f"创建容器失败 (image={image}): {exc}"
            ) from exc

        # 刷新状态，确保 container.status 反映实际运行状态
        await _to_thread(container.reload)

        logger.info(
            "容器已创建: id=%s, session=%s, type=%s, image=%s",
            container.short_id, self._session_id, sandbox_type, image,
        )
        return container

    async def _is_healthy(
        self, container: docker.models.containers.Container,
    ) -> bool:
        """检查容器是否仍然健康（running）。

        区分确定性失败（容器已删除）和瞬态错误（daemon 抖动）：
        - NotFound → 容器确已消失，返回 False
        - 其他异常 → 瞬态错误，保守返回 True 避免误重建
        """
        import docker.errors

        try:
            await _to_thread(container.reload)
            return container.status == "running"
        except docker.errors.NotFound:
            return False
        except Exception:
            logger.debug(
                "reload 容器 %s 瞬态失败，保守保持旧容器",
                container.short_id,
            )
            return True

    def _collect_env(self) -> dict[str, str]:
        """收集允许透传到容器的环境变量。"""
        env: dict[str, str] = {"HOME": CONTAINER_HOME}
        prefixes = self._config.env_passthrough_prefixes
        if not prefixes:
            return env
        for key, value in os.environ.items():
            if any(key.startswith(p) for p in prefixes):
                env[key] = value
        return env

    @staticmethod
    def _safe_resolve(path: Path, label: str) -> str:
        """将路径 resolve 为绝对路径，拒绝 symlink 挂载点。"""
        if path.is_symlink():
            raise SandboxCreateError(
                f"{label} 是符号链接，拒绝挂载: {path} -> {path.resolve()}"
            )
        resolved = path.resolve()
        if not resolved.exists():
            raise SandboxCreateError(f"{label} 路径不存在: {path}")
        if not resolved.is_dir():
            raise SandboxCreateError(f"{label} 不是目录: {resolved}")
        return str(resolved)

    # ------------------------------------------------------------------
    # StreamingProvider
    # ------------------------------------------------------------------

    async def execute_stream(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> AsyncIterator[SandboxExecChunk]:
        """流式执行命令（StreamingProvider 实现）。"""
        container = await self._ensure_container(sandbox_type)
        workdir = f"{WORKSPACE_MOUNT_PATH}/{cwd}" if cwd and cwd != "." else WORKSPACE_MOUNT_PATH

        async for chunk in self._exec_stream_internal(
            container, command, workdir=workdir, timeout=timeout, env=env,
        ):
            yield chunk

    # ------------------------------------------------------------------
    # 命令执行内部实现
    # ------------------------------------------------------------------

    async def _exec_stream_internal(
        self,
        container: docker.models.containers.Container,
        command: str,
        *,
        workdir: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
    ) -> AsyncIterator[SandboxExecChunk]:
        """docker-py 低级 API 流式执行。

        使用 api.exec_create + api.exec_start(stream=True, demux=True)。
        后台线程消费同步生成器，通过 loop.call_soon_threadsafe 推入 asyncio.Queue。
        超时通过容器内 timeout 命令实现，宿主侧做 5 秒兜底。
        """
        assert container.client is not None, "Container has no Docker client"
        api = container.client.api
        timeout_sec = max(1, math.ceil(timeout))
        wrapped_cmd = f"timeout {timeout_sec} bash -c {_shell_quote(command)}"

        # 合并额外环境变量
        exec_env: dict[str, str] | None = None
        if env:
            exec_env = dict(env)

        try:
            resp = await _to_thread(
                api.exec_create,
                container.id,
                cmd=["bash", "-c", wrapped_cmd],
                workdir=workdir,
                environment=exec_env,
            )
            exec_id = _unwrap_exec_id(resp)
        except Exception as exc:
            raise SandboxCommError(
                f"与容器 {container.short_id} 通信失败: {exc}"
            ) from exc

        try:
            output_gen = await _to_thread(
                api.exec_start, exec_id, stream=True, demux=True,
            )
        except Exception as exc:
            raise SandboxCommError(
                f"启动流式执行失败: {exc}"
            ) from exc

        chunk_queue: asyncio.Queue[SandboxExecChunk | None] = asyncio.Queue()
        loop = asyncio.get_running_loop()
        cancelled = False  # 信号：通知消费线程提前退出

        def _consume_stream() -> None:
            """在线程中消费 Docker 流式输出。"""
            try:
                for stdout_bytes, stderr_bytes in output_gen:
                    if cancelled:
                        break
                    if stdout_bytes:
                        loop.call_soon_threadsafe(
                            chunk_queue.put_nowait,
                            SandboxExecChunk(
                                kind="stdout",
                                data=stdout_bytes.decode("utf-8", errors="replace"),
                            ),
                        )
                    if stderr_bytes:
                        loop.call_soon_threadsafe(
                            chunk_queue.put_nowait,
                            SandboxExecChunk(
                                kind="stderr",
                                data=stderr_bytes.decode("utf-8", errors="replace"),
                            ),
                        )
            except Exception as exc:
                if not cancelled:
                    logger.warning("读取流式输出失败: %s", exc)
            finally:
                loop.call_soon_threadsafe(chunk_queue.put_nowait, None)

        consume_future = loop.run_in_executor(None, _consume_stream)

        try:
            while True:
                try:
                    chunk = await asyncio.wait_for(
                        chunk_queue.get(), timeout=timeout_sec + 5,
                    )
                except asyncio.TimeoutError:
                    yield SandboxExecChunk(kind="end", exit_code=-1, timed_out=True)
                    return

                if chunk is None:
                    break

                yield chunk
        finally:
            # 关闭 Docker stream 并中断消费线程
            cancelled = True
            _close_docker_stream(output_gen)
            try:
                await asyncio.wait_for(asyncio.shield(consume_future), timeout=5.0)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                logger.warning(
                    "流式输出消费线程未能及时结束: container=%s", container.short_id,
                )

        # 获取退出码
        try:
            inspect = await _to_thread(api.exec_inspect, exec_id)
            exit_code = inspect.get("ExitCode", -1)
        except Exception:
            exit_code = -1

        timed_out = exit_code == 124
        await self._persist_heartbeat(container)

        yield SandboxExecChunk(kind="end", exit_code=exit_code, timed_out=timed_out)

    def _fire_and_forget_heartbeat(
        self, container: docker.models.containers.Container,
    ) -> None:
        """Fire-and-forget 写入容器内心跳文件。不依赖 exit_code。"""
        try:
            loop = asyncio.get_running_loop()
            task = loop.create_task(self._persist_heartbeat(container))
            self._background_tasks.add(task)
            task.add_done_callback(self._background_tasks.discard)
        except RuntimeError:
            pass

    async def _persist_heartbeat(
        self, container: docker.models.containers.Container,
    ) -> None:
        """将当前 wall clock 写入容器内心跳文件。

        使用 put_archive 直接写文件，不依赖 exec（避免与 interactive exec 竞争）。
        注意：reap_orphans/_read_last_active 依赖同一路径和纯文本时间戳格式读取心跳，
        修改写入路径或格式时需要同步更新读取逻辑。
        """
        import io
        import tarfile

        wall_time = str(time.time())
        try:
            buf = io.BytesIO()
            with tarfile.open(fileobj=buf, mode="w") as tar:
                data = wall_time.encode("utf-8")
                info = tarfile.TarInfo(name=HEARTBEAT_FILE.rsplit("/", 1)[-1])
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
            buf.seek(0)
            await _to_thread(
                container.put_archive,
                HEARTBEAT_FILE.rsplit("/", 1)[0],  # "/tmp"
                buf,
            )
        except Exception:
            logger.debug("写入心跳文件失败: container=%s", container.short_id)

    # ------------------------------------------------------------------
    # InteractiveProvider
    # ------------------------------------------------------------------

    async def exec_interactive(
        self,
        command: str,
        *,
        cwd: str | None = None,
        timeout: float = 300,
    ) -> InteractiveSession:
        """交互式执行命令，返回双向 InteractiveSession。

        通过 Docker exec API 创建带 stdin+tty 的执行会话，
        后台 task 持续读取 stdout 并推入 session 队列，
        调用方通过 session.send_stdin() 发送输入。
        默认在 "default" 容器上执行。
        """
        container = await self._ensure_container("default")
        workdir = f"{WORKSPACE_MOUNT_PATH}/{cwd}" if cwd and cwd != "." else WORKSPACE_MOUNT_PATH
        assert container.client is not None, "Container has no Docker client"
        api = container.client.api

        resp = await _to_thread(
            api.exec_create,
            container.id,
            cmd=["bash", "-c", command],
            workdir=workdir,
            stdin=True,
            tty=True,
        )
        exec_id = _unwrap_exec_id(resp)

        sock = await _to_thread(
            api.exec_start, exec_id, socket=True, tty=True,
        )

        session = InteractiveSession()
        # docker exec_start(socket=True) 返回的对象可能是 SocketIO 包装器，
        # 底层 socket 在 _sock 属性中。Pyright 不知道这些内部类型。
        raw_sock: Any = getattr(sock, "_sock", sock)

        async def _send_stdin(data: str) -> None:
            try:
                await _to_thread(raw_sock.sendall, data.encode("utf-8"))
            except Exception as exc:
                logger.warning("写入 stdin 失败: %s", exc)

        session._stdin_callback = _send_stdin

        # 周期性心跳 task：每 10 秒刷新一次，即使会话空闲也保持活跃
        heartbeat_interval = 10.0
        heartbeat_stop = asyncio.Event()

        async def _heartbeat_loop() -> None:
            while not heartbeat_stop.is_set():
                await self._persist_heartbeat(container)
                try:
                    await asyncio.wait_for(heartbeat_stop.wait(), timeout=heartbeat_interval)
                    return  # stop 被 set，退出
                except asyncio.TimeoutError:
                    pass  # 继续下一轮

        heartbeat_task = asyncio.create_task(_heartbeat_loop())
        self._background_tasks.add(heartbeat_task)
        heartbeat_task.add_done_callback(self._background_tasks.discard)

        async def _read_loop() -> None:
            timed_out = False
            try:
                while True:
                    try:
                        data = await asyncio.wait_for(
                            _to_thread(raw_sock.recv, 4096),
                            timeout=timeout,
                        )
                    except asyncio.TimeoutError:
                        timed_out = True
                        break

                    if not data:
                        break

                    text = data.decode("utf-8", errors="replace")
                    session._push(SandboxInteractiveChunk(
                        kind="stdout", data=text,
                    ))
            except Exception as exc:
                logger.warning("读取交互输出失败: %s", exc)
                session._push(SandboxInteractiveChunk(
                    kind="stderr", data=f"读取失败: {exc}",
                ))
            finally:
                # 停止周期性心跳
                heartbeat_stop.set()

                if timed_out:
                    # P1: 终止容器侧 exec 进程，避免孤儿进程
                    try:
                        raw_sock.close()
                    except Exception:
                        pass
                    try:
                        inspect = await _to_thread(api.exec_inspect, exec_id)
                        pid = inspect.get("Pid", 0)
                        if pid:
                            await _to_thread(
                                container.exec_run,
                                cmd=["kill", "-9", str(pid)],
                            )
                    except Exception as exc:
                        logger.debug("终止超时 exec 进程失败: %s", exc)
                    exit_code = -1
                else:
                    try:
                        inspect = await _to_thread(api.exec_inspect, exec_id)
                        exit_code = inspect.get("ExitCode", -1)
                    except Exception:
                        exit_code = -1
                session._push(SandboxInteractiveChunk(
                    kind="end", exit_code=exit_code,
                ))
                try:
                    raw_sock.close()
                except Exception:
                    pass

        reader_task = asyncio.create_task(_read_loop())
        session._reader_task = reader_task
        self._background_tasks.add(reader_task)
        reader_task.add_done_callback(self._background_tasks.discard)

        return session

    # ------------------------------------------------------------------
    # DepsInstallProvider
    # ------------------------------------------------------------------

    # 依赖安装时清除的代理变量，避免容器继承的宿主代理干扰 pip
    _CLEAN_INSTALL_ENV: dict[str, str] = {
        "HTTP_PROXY": "",
        "HTTPS_PROXY": "",
        "ALL_PROXY": "",
        "http_proxy": "",
        "https_proxy": "",
        "all_proxy": "",
    }

    async def install_requirements(
        self,
        *,
        cache_key: str,
        sandbox_type: str = "default",
        requirements_path: str | None = None,
        pyproject_path: str | None = None,
        inline_packages: list[str] | None = None,
    ) -> None:
        """在容器中安装 Python 依赖（DepsInstallProvider 实现）。

        使用 (container_id, sandbox_type, cache_key) 三元组做安装记忆，
        同一容器+同一 cache_key 不重复安装。容器重建后缓存自动失效。
        """
        container = await self._ensure_container(sandbox_type)
        container_id: str = container.id or container.short_id or ""

        memo_key = (container_id, sandbox_type, cache_key)
        if memo_key in self._deps_installed:
            logger.debug(
                "跳过依赖安装 (已缓存): cache_key=%s, sandbox_type=%s",
                cache_key, sandbox_type,
            )
            return

        if requirements_path:
            await self._pip_install(
                container, "-r", requirements_path,
            )

        if pyproject_path:
            # pyproject.toml 可能在只读挂载上，复制到可写临时目录后安装
            project_dir = pyproject_path.rsplit("/", 1)[0] if "/" in pyproject_path else "."
            tmp_dir = f"/tmp/_blade_deps_{uuid.uuid4().hex[:8]}"
            copy_cmd = f"cp -r {_shell_quote(project_dir)} {tmp_dir}"
            await self._exec_in_container(container, copy_cmd)
            await self._pip_install(container, tmp_dir)

        if inline_packages:
            for pkg in inline_packages:
                await self._pip_install(container, pkg)

        self._deps_installed.add(memo_key)
        logger.info(
            "依赖安装完成: cache_key=%s, sandbox_type=%s, container=%s",
            cache_key, sandbox_type, container.short_id,
        )

    async def _pip_install(
        self,
        container: docker.models.containers.Container,
        *args: str,
    ) -> None:
        """在容器中执行 pip install，清除代理环境变量。"""
        quoted_args = " ".join(_shell_quote(a) for a in args)
        cmd = f"pip install --no-cache-dir {quoted_args}"

        exit_code: int | None = None
        output_parts: list[str] = []

        async for chunk in self._exec_stream_internal(
            container, cmd,
            workdir=WORKSPACE_MOUNT_PATH,
            timeout=300,
            env=self._CLEAN_INSTALL_ENV,
        ):
            if chunk.kind in ("stdout", "stderr"):
                output_parts.append(chunk.data)
            elif chunk.kind == "end":
                exit_code = chunk.exit_code

        if exit_code != 0:
            output = "".join(output_parts).strip()
            raise SandboxError(
                f"pip install {quoted_args} 失败 (exit {exit_code}): {output[-500:]}"
            )

    async def _exec_in_container(
        self,
        container: docker.models.containers.Container,
        command: str,
    ) -> None:
        """在容器中执行简单命令（无截断、无事件）。"""
        async for chunk in self._exec_stream_internal(
            container, command,
            workdir=WORKSPACE_MOUNT_PATH,
            timeout=60,
        ):
            if chunk.kind == "end" and chunk.exit_code != 0:
                raise SandboxError(
                    f"容器命令失败 (exit {chunk.exit_code}): {command}"
                )

    # ------------------------------------------------------------------
    # 孤儿容器回收
    # ------------------------------------------------------------------

    @staticmethod
    async def reap_orphans(
        *,
        timeout_sec: int = 1800,
        grace_period_sec: int = 300,
    ) -> None:
        """扫描并回收无主 blade 容器。

        按 ``blade.session_id`` label 扫描所有容器，分层判断最后活跃时间：
        1. 容器内心跳文件（反映实际使用时间）
        2. label 时间戳（创建时写入）
        3. running 容器在保护窗口内视为活跃（刚创建还没写心跳）
        4. 超过 timeout_sec 的无主容器回收
        """
        import docker
        import docker.errors

        try:
            client = docker.from_env()
            containers = await _to_thread(
                client.containers.list,
                filters={"label": LABEL_SESSION},
                all=True,
            )
        except Exception as exc:
            logger.warning("orphan 扫描失败: %s", exc)
            return

        now = time.time()
        reaped = 0
        skipped = 0

        for container in containers:
            last_active = await _read_last_active(
                container, grace_period_sec=grace_period_sec,
            )
            if last_active is None:
                # 瞬态错误，跳过此容器
                skipped += 1
                continue

            idle_sec = now - last_active
            if idle_sec < timeout_sec:
                skipped += 1
                continue

            sid = container.labels.get(LABEL_SESSION, "?")
            stype = container.labels.get(LABEL_TYPE, "?")
            try:
                await _to_thread(container.remove, force=True)
                reaped += 1
                logger.info(
                    "已回收无主容器: id=%s, session=%s, type=%s, idle=%.0fs",
                    container.short_id, sid, stype, idle_sec,
                )
            except Exception as exc:
                logger.warning(
                    "回收容器 %s 失败: %s", container.short_id, exc,
                )

        if reaped or skipped:
            logger.info(
                "orphan 扫描完成: 回收 %d 个, 跳过 %d 个",
                reaped, skipped,
            )


# ---------------------------------------------------------------------------
# 模块级辅助函数
# ---------------------------------------------------------------------------


async def _read_last_active(
    container: Any,
    *,
    grace_period_sec: int = 300,
) -> float | None:
    """读取容器的最后活跃时间。

    返回 wall clock 时间戳，或 None 表示瞬态错误应跳过此容器。

    分层策略：
    1. running 容器：尝试从容器内心跳文件读取
    2. 回退到 label 时间戳
    3. running 容器在保护窗口内视为活跃（返回 now）
    4. 超过保护窗口或 stopped 容器按 label 老化
    """
    import docker.errors

    now = time.time()

    # 1. running 容器尝试读取心跳文件
    if container.status == "running":
        try:
            exit_code, output = await _to_thread(
                container.exec_run,
                cmd=["cat", HEARTBEAT_FILE],
            )
            if exit_code == 0:
                return float(output.strip())
        except docker.errors.APIError:
            # 瞬态错误：不回收也不标记为活跃
            return None
        except Exception:
            pass

    # 2. 回退到 label 时间戳
    label_ts: float | None = None
    label_str = container.labels.get(LABEL_LAST_ACTIVE, "")
    try:
        label_ts = float(label_str)
    except (ValueError, TypeError):
        pass

    # 3. running 容器在保护窗口内
    if container.status == "running" and label_ts is not None:
        age = now - label_ts
        if age < grace_period_sec:
            return now  # 保护窗口内视为活跃

    # 4. 超过保护窗口或 stopped 容器按 label 老化
    return label_ts if label_ts is not None else 0.0


def _close_docker_stream(output_gen: Any) -> None:
    """关闭 Docker 流式输出生成器，中断底层 socket 读取。"""
    close = getattr(output_gen, "close", None)
    if callable(close):
        try:
            close()
        except Exception:
            pass


def _shell_quote(s: str) -> str:
    """Shell-safe quote helper."""
    return shlex.quote(s)


def _unwrap_exec_id(resp: Any) -> str:
    """Normalize docker exec_create response to a raw exec id string."""
    if isinstance(resp, str):
        return resp
    if isinstance(resp, dict):
        exec_id = resp.get("Id")
        if isinstance(exec_id, str) and exec_id:
            return exec_id
    raise ValueError(f"无法解析 exec id: {resp!r}")
