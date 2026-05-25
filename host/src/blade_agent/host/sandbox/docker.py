"""Docker 容器沙盒，实现 SandboxProvider + StreamingProvider + DepsInstallProvider。"""

from __future__ import annotations

import asyncio
import logging
import math
import os
import re
import time
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Mapping

from blade_agent.core.protocols.execution import ExecuteResult, LsEntry

from .docker_bg import (
    BACKGROUND_MOUNT_PATH,
    SUPERVISOR_CONTAINER_PATH,
    DockerBackgroundMixin,
    read_last_active,
)
from .docker_utils import (
    HOST_GATEWAY_ALIAS,
    LOCAL_NPM_REGISTRY,
    LOCAL_PIP_INDEX_URL,
    PROXY_ENV_KEYS,
    close_docker_stream,
    rewrite_loopback_proxy,
    shell_quote,
    unwrap_exec_id,
)
from .docker_runtime import (
    collect_container_env,
    current_container_id,
    load_current_container_mounts,
    resolve_container_user,
    resolve_mount_source,
    safe_resolve_dir,
)
from .local import DEFAULT_MAX_PIPE_CAPTURE_BYTES, LocalSandboxProvider
from .protocol import SandboxExecChunk

if TYPE_CHECKING:
    import docker.models.containers

    from blade_agent.core.events import EventHandler
logger = logging.getLogger(__name__)
_to_thread = asyncio.to_thread

WORKSPACE_MOUNT_PATH = "/workspace"
SKILLS_MOUNT_PATH = "/opt/blade/skills"
CONTAINER_HOME = "/root"
BAKED_AGENTS_MD_PATH = "/root/.blade/AGENTS.md"
LABEL_SESSION = "blade.session_id"
LABEL_TYPE = "blade.sandbox_type"
LABEL_LAST_ACTIVE = "blade.last_active"
HEARTBEAT_FILE = "/tmp/.blade_last_active"

# Docker 容器名只允许 [a-zA-Z0-9_.-]，且首字符必须是 [a-zA-Z0-9]。
_CONTAINER_NAME_SAFE = re.compile(r"[^a-zA-Z0-9_.-]+")


def _build_container_name(session_id: str, sandbox_type: str) -> str:
    """生成 docker ps 一眼能定位的容器名：blade-{session}-{type}-{short}。

    short 后缀让 backend 重启或并发 reap 时不会和遗留同名容器冲撞；运维仍可按
    `docker ps --filter "name=blade-<session>-"` 精确锁到目标会话。
    """
    short = uuid.uuid4().hex[:6]
    sanitized_session = _CONTAINER_NAME_SAFE.sub("-", session_id).strip("-") or "anon"
    sanitized_type = _CONTAINER_NAME_SAFE.sub("-", sandbox_type).strip("-") or "default"
    name = f"blade-{sanitized_session}-{sanitized_type}-{short}"
    if not name[:1].isalnum():
        name = f"b-{name}"
    # docker name 上限 253，session_id 理论上不会超，截断兜底防御
    return name[:253]

@dataclass
class SandboxConfig:
    """Docker 沙盒配置。"""

    image: str = "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:latest"
    session_cleanup_timeout_sec: int = 1800
    orphan_grace_period_sec: int = 300
    local_registry: bool = False
    #: 本地嵌套 LocalSandboxProvider 每条 PIPE 原始捕获字节上限（与 SANDBOX_MAX_PIPE_CAPTURE_BYTES 对齐）。
    max_pipe_capture_bytes: int = DEFAULT_MAX_PIPE_CAPTURE_BYTES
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

class DockerSandboxProvider(DockerBackgroundMixin):
    """Docker 容器沙盒 provider。"""

    CONTAINER_SESSION_DIR: str = WORKSPACE_MOUNT_PATH

    def __init__(
        self,
        root: Path,
        *,
        bg_logs_dir: Path | None = None,
        skills_root: Path | None = None,
        image: str = "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:latest",
        event_handler: EventHandler | None = None,
        session_id: str = "",
        max_output_bytes: int = 100 * 1024,
        config: SandboxConfig | None = None,
    ) -> None:
        self._root = root.resolve()
        self._root.mkdir(parents=True, exist_ok=True)
        self._session_root = self._root.parent
        self._skills_root = skills_root.resolve() if skills_root is not None else None
        self._bg_logs_root = (
            bg_logs_dir.resolve()
            if bg_logs_dir is not None
            else (self._root / ".agent" / "bg_logs").resolve()
        )
        self._bg_logs_root.mkdir(parents=True, exist_ok=True)
        self._image = image
        self.event_handler = event_handler
        self._session_id = session_id or f"session-{uuid.uuid4().hex[:12]}"
        self._max_output_bytes = max_output_bytes
        self._config = config or SandboxConfig(image=image)
        self._id = f"docker-{uuid.uuid4().hex[:12]}"

        # 文件 I/O 委托
        self._local = LocalSandboxProvider(
            root=self._root,
            max_output_bytes=max_output_bytes,
            max_pipe_capture_bytes=self._config.max_pipe_capture_bytes,
        )

        # 容器池
        self._containers: dict[str, docker.models.containers.Container] = {}
        self._container_locks: dict[str, asyncio.Lock] = {}
        self._container_ids: dict[str, str] = {}  # sandbox_type → 当前容器 id
        self._deps_installed: set[tuple[str, str, str, str]] = set()  # (container_id, image_digest, sandbox_type, cache_key)
        self._image_digests: dict[str, str] = {}  # sandbox_type → image digest
        self._background_run_nonces: dict[str, str] = {}
        self._last_known_background_status: dict[str, dict[str, Any] | None] = {}
        self._background_tasks: set[asyncio.Task[Any]] = set()
        self._docker_client: Any = None
        self._cached_agents_md: str | None = None
        self._agents_md_lock = asyncio.Lock()
        self._agents_md_missing = False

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
                    "请安装: pip install blade-agent-host[sandbox]"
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
        if path == BAKED_AGENTS_MD_PATH:
            return await self._read_container_file(path)
        return await self._local.read_file(path)

    async def read_baked_agents_md(self) -> str | None:
        if self._cached_agents_md is not None:
            return self._cached_agents_md
        if self._agents_md_missing:
            return None
        async with self._agents_md_lock:
            if self._cached_agents_md is not None:
                return self._cached_agents_md
            if self._agents_md_missing:
                return None
            try:
                content = await self._read_container_file(BAKED_AGENTS_MD_PATH)
            except FileNotFoundError:
                self._agents_md_missing = True
                return None
            except Exception:
                logger.warning("failed to read baked AGENTS.md from sandbox", exc_info=True)
                return None
            self._cached_agents_md = content
            return self._cached_agents_md

    async def _read_container_file(self, path: str) -> str:
        result = await self.execute_command(
            f"cat {shell_quote(path)}",
            cwd=".",
            timeout=5,
        )
        if result.exit_code == 0:
            return result.output
        logger.warning(
            "failed to read file from sandbox: path=%s exit_code=%s output=%s",
            path,
            result.exit_code,
            result.output.strip(),
        )
        # cat exits 1 when the file is absent or unreadable; treat as
        # permanent. Other exit codes (124 timeout, 130 SIGINT, etc.) are
        # likely transient — surface them as OSError so callers may retry.
        if result.exit_code == 1:
            raise FileNotFoundError(path)
        raise OSError(f"cat exit_code={result.exit_code} for {path}")

    def cached_agents_md(self) -> str | None:
        return self._cached_agents_md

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
                    if entry[2] != sandbox_type
                }
                self._image_digests.pop(sandbox_type, None)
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
                # 容器不健康，尝试移除后重建
                old_id = container.short_id
                logger.warning(
                    "容器 %s (session=%s, type=%s) 不健康，重建",
                    old_id, self._session_id, sandbox_type,
                )
                try:
                    await _to_thread(container.remove, force=True)
                except Exception as exc:
                    import docker.errors

                    if not isinstance(exc, docker.errors.NotFound):
                        # 移除失败（非 NotFound）：保留跟踪状态，
                        # 避免旧容器变成未跟踪的幽灵容器。
                        # reap_orphans 根据 label 扫描兜底回收。
                        logger.warning(
                            "移除不健康容器 %s 失败，保留跟踪状态: %s",
                            old_id, exc,
                        )
                        raise SandboxError(
                            f"容器 {old_id} 不健康且无法移除，sandbox_type={sandbox_type}"
                        ) from exc
                    # NotFound → 容器已不存在，视为移除成功
                    logger.debug("容器 %s 已不存在 (NotFound)，继续重建", old_id)

                # 旧容器已移除，先清除跟踪状态再创建新容器。
                # 这样即使 _create_container 失败，下次重试时
                # _containers 中不会残留已删除的容器引用。
                self._containers.pop(sandbox_type, None)
                self._container_ids.pop(sandbox_type, None)
                self._image_digests.pop(sandbox_type, None)
                self._deps_installed = {
                    entry for entry in self._deps_installed
                    if entry[2] != sandbox_type
                }

            container = await self._create_container(sandbox_type)
            self._containers[sandbox_type] = container

            # 容器代际变化检测 → 清除旧依赖缓存
            container_id: str = container.id or container.short_id or ""
            previous_id = self._container_ids.get(sandbox_type)
            if previous_id is not None and previous_id != container_id:
                self._deps_installed = {
                    entry for entry in self._deps_installed
                    if not (entry[2] == sandbox_type and entry[0] != container_id)
                }
            self._container_ids[sandbox_type] = container_id

            from blade_agent.core.events import emit

            emit(
                self.event_handler,
                "sandbox:created",
                self._session_id,
                container_id=container.short_id,
                sandbox_type=sandbox_type,
                image=self._image,
            )
            return container

    async def _create_container(
        self, sandbox_type: str,
    ) -> docker.models.containers.Container:
        """创建一个新的 Docker 容器。"""
        import docker.errors

        client = self._get_client()
        image = self._image

        container_id = current_container_id()
        if container_id is None:
            current_mounts = ()
        else:
            try:
                current_mounts = load_current_container_mounts(client)
            except Exception as exc:
                raise SandboxCreateError(
                    f"无法读取当前容器挂载信息，拒绝继续创建 sandbox: {exc}"
                ) from exc
        running_in_container = container_id is not None
        try:
            workspace_resolved = safe_resolve_dir(self._root, "workspace")
            # 优先使用 BLADE_AGENT_HOST_DIR 显式映射
            host_remapped = self._remap_to_host(workspace_resolved)
            if host_remapped is not None:
                workspace_str = str(host_remapped)
            else:
                workspace_source = resolve_mount_source(workspace_resolved, current_mounts)
                if running_in_container and workspace_source is None:
                    raise SandboxCreateError(
                        f"workspace 路径未出现在当前容器挂载中，拒绝继续创建 sandbox: {workspace_resolved}"
                    )
                workspace_str = str(workspace_source or workspace_resolved)
        except ValueError as exc:
            raise SandboxCreateError(str(exc)) from exc
        volumes: dict[str, dict[str, str]] = {
            workspace_str: {"bind": WORKSPACE_MOUNT_PATH, "mode": "rw"},
            str(self._supervisor_mount_source(
                current_mounts=current_mounts,
                running_in_container=running_in_container,
            )): {"bind": SUPERVISOR_CONTAINER_PATH, "mode": "ro"},
            str(self._bg_logs_mount_source(
                current_mounts=current_mounts,
                running_in_container=running_in_container,
            )): {"bind": BACKGROUND_MOUNT_PATH, "mode": "rw"},
        }
        if self._skills_root is not None:
            try:
                skills_resolved = safe_resolve_dir(self._skills_root, "skills_root")
                skills_host = self._remap_to_host(skills_resolved)
                if skills_host is not None:
                    skills_str = str(skills_host)
                else:
                    skills_source = resolve_mount_source(skills_resolved, current_mounts)
                    if running_in_container and skills_source is None:
                        raise SandboxCreateError(
                            "skills_root 路径未出现在当前容器挂载中，拒绝继续创建 sandbox: "
                            f"{skills_resolved}"
                        )
                    skills_str = str(skills_source or skills_resolved)
            except ValueError as exc:
                raise SandboxCreateError(str(exc)) from exc
            volumes[skills_str] = {"bind": SKILLS_MOUNT_PATH, "mode": "ro"}

        env = self._collect_env()
        run_kwargs: dict[str, Any] = {
            "image": image,
            "detach": True,
            "name": _build_container_name(self._session_id, sandbox_type),
            "user": self._resolve_container_user(),
            "volumes": volumes,
            "working_dir": WORKSPACE_MOUNT_PATH,
            "environment": env,
            "labels": {
                LABEL_SESSION: self._session_id,
                LABEL_TYPE: sandbox_type,
                LABEL_LAST_ACTIVE: str(time.time()),
            },
            "command": "sleep infinity",
            "network_mode": "bridge",
            "extra_hosts": {HOST_GATEWAY_ALIAS: "host-gateway"},
        }
        try:
            container = await _to_thread(
                client.containers.run,
                **run_kwargs,
            )
        except docker.errors.ImageNotFound:
            raise SandboxCreateError(
                f"沙盒镜像 '{image}' 不存在，请先构建: docker build -t {image} <dockerfile-path>"
            )
        except docker.errors.APIError as exc:
            raise SandboxCreateError(
                f"创建容器失败 (image={image}): {exc}"
            ) from exc

        # 刷新状态；reload 超时或失败时主动移除，避免产生幽灵容器。
        try:
            await asyncio.wait_for(_to_thread(container.reload), timeout=10)
        except (asyncio.TimeoutError, Exception) as exc:
            logger.warning(
                "容器 %s 创建后 reload 失败，移除避免幽灵容器: %s",
                container.short_id, exc,
            )
            try:
                await _to_thread(container.remove, force=True)
            except Exception:
                logger.warning(
                    "移除幽灵容器 %s 失败，依赖 reap_orphans 兜底",
                    container.short_id,
                )
            raise SandboxCreateError(
                f"容器创建后状态刷新失败 (image={image}): {exc}"
            ) from exc

        # 缓存镜像 digest，用于依赖安装缓存失效
        try:
            img = container.image
            digests = getattr(img, "attrs", {}).get("RepoDigests", [])
            self._image_digests[sandbox_type] = digests[0] if digests else img.id
        except Exception:
            self._image_digests[sandbox_type] = ""

        logger.info(
            "容器已创建: id=%s, session=%s, type=%s, image=%s",
            container.short_id, self._session_id, sandbox_type, image,
        )
        return container

    def _collect_env(self) -> dict[str, str]:
        env = collect_container_env(
            home=CONTAINER_HOME,
            prefixes=self._config.env_passthrough_prefixes,
            environ=os.environ,
            proxy_env_keys=set(PROXY_ENV_KEYS),
            rewrite_proxy=rewrite_loopback_proxy,
        )
        if self._config.local_registry:
            env["PIP_INDEX_URL"] = LOCAL_PIP_INDEX_URL
            env["PIP_TRUSTED_HOST"] = HOST_GATEWAY_ALIAS
            env["NPM_CONFIG_REGISTRY"] = LOCAL_NPM_REGISTRY
        return env

    def _resolve_container_user(self) -> str | None:
        return resolve_container_user()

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
            await asyncio.wait_for(_to_thread(container.reload), timeout=10)
            return container.status == "running"
        except docker.errors.NotFound:
            return False
        except asyncio.TimeoutError:
            logger.warning(
                "reload 容器 %s 超时 (10s)，保守保持旧容器",
                container.short_id,
            )
            return True
        except Exception:
            logger.debug(
                "reload 容器 %s 瞬态失败，保守保持旧容器",
                container.short_id,
            )
            return True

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
        wrapped_cmd = f"timeout {timeout_sec} bash -c {shell_quote(command)}"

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
            exec_id = unwrap_exec_id(resp)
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
                    loop.call_soon_threadsafe(
                        chunk_queue.put_nowait,
                        SandboxExecChunk(
                            kind="stderr",
                            data=f"Stream error: {exc}",
                        ),
                    )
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
            close_docker_stream(output_gen)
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

        使用 put_archive 直接写文件，不依赖 exec。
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

        使用 (container_id, image_digest, sandbox_type, cache_key) 四元组做
        安装记忆。同一容器+同一镜像+同一 cache_key 不重复安装。
        容器重建或镜像更新后缓存自动失效。
        """
        container = await self._ensure_container(sandbox_type)
        container_id: str = container.id or container.short_id or ""
        image_digest = self._image_digests.get(sandbox_type, "")

        memo_key = (container_id, image_digest, sandbox_type, cache_key)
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
            copy_cmd = f"cp -r {shell_quote(project_dir)} {tmp_dir}"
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
        quoted_args = " ".join(shell_quote(a) for a in args)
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
            last_active = await read_last_active(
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
