"""Docker 容器沙盒，实现 SandboxProvider + StreamingProvider + DepsInstallProvider。"""

from __future__ import annotations

import asyncio
import logging
import math
import os
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Mapping

from blade_agent.core.protocols.execution import ExecuteResult, LsEntry

from ._docker_persistent import (
    LABEL_PERSISTENT,
    LABEL_USER_ID,
    ResetResult,
    UpgradeResult,
    _build_persistent_container_name,
    _build_user_home_volume_name,
    _persistent_container_locks,
    _persistent_deps_installed,
    _persistent_lock_key,
    _sanitize_container_name_part,
    read_persistent_container_version,
    resolve_newest_local_sandbox_image,
    reset_user_computer,
    upgrade_user_computer,
)
from ._docker_deps import DockerDepsMixin
from ._docker_reaper import reap_orphans as _reap_orphans
from .docker_bg import (
    BACKGROUND_MOUNT_PATH,
    SUPERVISOR_CONTAINER_PATH,
    DockerBackgroundMixin,
    read_last_active,
)
from .docker_utils import (
    PROXY_ENV_KEYS,
    apply_package_registry_env,
    close_docker_stream,
    rewrite_loopback_proxy,
    shell_quote,
    unwrap_exec_id,
)
from .container_spec import (
    CONTAINER_AGENT_HOME,
    WORKSPACE_MOUNT_PATH,
    build_sandbox_container_spec,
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

__all__ = [
    "DockerSandboxProvider",
    "ResetResult",
    "SandboxCommError",
    "SandboxConfig",
    "SandboxCreateError",
    "SandboxError",
    "UpgradeResult",
    "_persistent_deps_installed",
    "read_persistent_container_version",
    "read_last_active",
    "resolve_newest_local_sandbox_image",
    "reset_user_computer",
    "upgrade_user_computer",
]

SKILLS_MOUNT_PATH = "/opt/blade/skills"
BLADE_CLI_CONTAINER_PATH = "/usr/local/bin/blade"
CONTAINER_HOME = "/root"
# Hack：把容器内 HOME 指到 workspace 下的子目录，而不是 /root。
# 目的：让 pip install --user、npm/pnpm 缓存、~/.config 等"用户级"安装与缓存
# 全部落在 /workspace 内。workspace 是 bind mount（持久 session 下还是 per-user
# 持久目录），于是这些东西既能跨 session 持久化，又能被 Read/Ls/Grep 等文件工具
# 读到（文件工具走 host 侧 workspace，读不到 /root）。
# 用子目录 .home 而非 /workspace 根，避免 .cache/.local/.npm 等隐藏目录污染用户文件树根部。
# 注意：系统级安装（apt、不带 --user 的 pip 装到 /usr）不受 HOME 影响，仍不持久。
BAKED_AGENTS_MD_PATH = "/root/.blade/AGENTS.md"
LABEL_SESSION = "blade.session_id"
LABEL_TYPE = "blade.sandbox_type"
LABEL_LAST_ACTIVE = "blade.last_active"
HEARTBEAT_FILE = "/tmp/.blade_last_active"


def _default_blade_cli_path() -> Path:
    return Path(__file__).resolve().parents[5] / "cli" / "dist" / "blade"


def _resolve_blade_cli_path() -> Path | None:
    override = os.environ.get("BLADE_CLI_PATH", "").strip()
    candidate = Path(override).expanduser() if override else _default_blade_cli_path()
    try:
        resolved = candidate.resolve()
    except OSError:
        return None
    if resolved.is_file():
        return resolved
    return None


def _build_container_name(session_id: str, sandbox_type: str) -> str:
    """生成 docker ps 一眼能定位的容器名：blade-{session}-{type}-{short}。

    short 后缀让 backend 重启或并发 reap 时不会和遗留同名容器冲撞；运维仍可按
    `docker ps --filter "name=blade-<session>-"` 精确锁到目标会话。
    """
    short = uuid.uuid4().hex[:6]
    sanitized_session = _sanitize_container_name_part(session_id, "anon")
    sanitized_type = _sanitize_container_name_part(sandbox_type, "default")
    name = f"blade-{sanitized_session}-{sanitized_type}-{short}"
    if not name[:1].isalnum():
        name = f"b-{name}"
    # docker name 上限 253，session_id 理论上不会超，截断兜底防御
    return name[:253]


def _normalize_port_bindings(
    port_bindings: Sequence[Any] | Mapping[int, int] | None,
) -> tuple[tuple[int, int], ...]:
    """Normalize ``(host_port, container_port)`` pairs for docker-py ports."""
    if not port_bindings:
        return ()
    items = port_bindings.items() if isinstance(port_bindings, Mapping) else port_bindings
    normalized: list[tuple[int, int]] = []
    for item in items:
        if isinstance(item, tuple | list) and len(item) == 2:
            host_port, container_port = item
        else:
            host_port = getattr(item, "host_port")
            container_port = getattr(item, "container_port")
        host = int(host_port)
        container = int(container_port)
        if host <= 0 or container <= 0:
            raise ValueError("port bindings must use positive ports")
        normalized.append((host, container))
    return tuple(sorted(normalized, key=lambda item: (item[1], item[0])))


async def _call_reap_callback(
    callback: Callable[[str], int | None | Awaitable[int | None]] | None,
    session_id: str,
) -> None:
    if callback is None:
        return
    try:
        result = callback(session_id)
        if hasattr(result, "__await__"):
            await result
    except Exception:
        logger.warning("orphan 回收后释放 session 资源失败: session=%s", session_id, exc_info=True)



@dataclass
class SandboxConfig:
    """Docker 沙盒配置。"""

    image: str = "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:latest"
    session_cleanup_timeout_sec: int = 1800
    orphan_grace_period_sec: int = 300
    pip_index_url: str = ""
    npm_config_registry: str = ""
    temp_mem_limit: str = "768m"
    temp_cpu_shares: int = 512
    temp_storage_size: str = "5G"
    persistent_mem_limit: str = "1g"
    persistent_cpu_shares: int = 1024
    persistent_storage_size: str = "8G"
    pids_limit: int = 512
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

class DockerSandboxProvider(DockerBackgroundMixin, DockerDepsMixin):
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
        user_id: str | None = None,
        is_persistent: bool = False,
        port_bindings: Sequence[Any] | Mapping[int, int] | None = None,
        user_home_host_path: Path | None = None,
    ) -> None:
        if is_persistent and not user_id:
            raise ValueError("user_id is required for persistent Docker sandbox")
        self._root = root.resolve()
        self._root.mkdir(parents=True, exist_ok=True)
        # 预建容器 HOME 目录（CONTAINER_AGENT_HOME=/workspace/.home），否则容器内
        # 很多工具会因 HOME 不存在而报错。workspace 是 bind mount，host 侧建好即可。
        # 当 user_home_host_path 存在时，Docker 会直接 bind mount 到 .home，
        # 不需要在 host 侧创建 symlink —— server 端通过 session_manager.user_home_for_session() 解析。
        if user_home_host_path is None:
            home_dir = self._root / ".home"
            if not home_dir.exists():
                home_dir.mkdir(parents=True, exist_ok=True)
        self._user_home_host_path = user_home_host_path
        self._session_root = self._root.parent
        self._skills_root = skills_root.resolve() if skills_root is not None else None
        self._bg_logs_root = (
            bg_logs_dir.resolve()
            if bg_logs_dir is not None
            else (self._root / ".agent" / "bg_tasks").resolve()
        )
        self._bg_logs_root.mkdir(parents=True, exist_ok=True)
        self._image = image
        self.event_handler = event_handler
        self._session_id = session_id or f"session-{uuid.uuid4().hex[:12]}"
        self._max_output_bytes = max_output_bytes
        self._config = config or SandboxConfig(image=image)
        self._user_id = user_id
        self._is_persistent = is_persistent
        self._port_bindings = _normalize_port_bindings(port_bindings)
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
                if self._is_persistent:
                    # 持久容器不 stop / 不 rm —— 只是当前 provider 实例不再持有引用。
                    # reap_orphans 根据心跳 idle > timeout 决定何时 stop；reset_user_computer 决定何时 rm。
                    await self._persist_heartbeat(container)
                    del self._containers[sandbox_type]
                    self._container_ids.pop(sandbox_type, None)
                    self._container_locks.pop(sandbox_type, None)
                    self._image_digests.pop(sandbox_type, None)
                    continue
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
        if self._is_persistent:
            return await self._ensure_persistent_container(sandbox_type)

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

            container = await self._create_container(
                sandbox_type,
                port_bindings=self._port_bindings,
            )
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

    async def _ensure_persistent_container(
        self, sandbox_type: str,
    ) -> docker.models.containers.Container:
        assert self._user_id is not None
        import docker.errors

        name = self._build_container_name(sandbox_type)
        lock = _persistent_container_locks.setdefault(_persistent_lock_key(self._user_id, sandbox_type), asyncio.Lock())
        async with lock:
            container = self._containers.get(sandbox_type)
            if container is not None and await self._is_healthy(container):
                return container

            client = self._get_client()
            try:
                container = await _to_thread(client.containers.get, name)
                if container.status != "running":
                    await _to_thread(container.start)
                    await _to_thread(container.reload)
            except docker.errors.NotFound:
                container = await self._create_persistent_container_with_retry(sandbox_type, name)

            self._containers[sandbox_type] = container
            container_id: str = container.id or container.short_id or ""
            self._container_ids[sandbox_type] = container_id
            self._cache_image_digest(sandbox_type, container)
            # ensure 时刷一次心跳，让 reap 看到真实活跃时间。
            await self._persist_heartbeat(container)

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

    async def _create_persistent_container_with_retry(
        self,
        sandbox_type: str,
        name: str,
    ) -> docker.models.containers.Container:
        """创建持久容器；遇到 name Conflict（并发竞态）时回退到 get(name) 复用。

        Docker name conflict 表示同名容器已存在（多 server 实例 / 进程重启同时
        ensure 时的常见竞态），此时直接 get 一定能拿到刚刚被另一方创建的实例。
        其他错误（image not found、daemon error 等）直接上抛。
        """
        import docker.errors

        client = self._get_client()
        try:
            return await self._create_container(
                sandbox_type,
                port_bindings=self._port_bindings,
            )
        except SandboxCreateError as exc:
            cause = exc.__cause__
            if isinstance(cause, docker.errors.APIError) and "Conflict" in str(cause):
                return await _to_thread(client.containers.get, name)
            raise

    async def _create_container(
        self, sandbox_type: str,
        *,
        port_bindings: Sequence[tuple[int, int]] = (),
    ) -> docker.models.containers.Container:
        """创建一个新的 Docker 容器。"""
        import docker.errors

        client = self._get_client()
        image = self._image
        if self._is_persistent:
            newest_local_image = resolve_newest_local_sandbox_image(client, self._image)
            if newest_local_image is not None:
                image = newest_local_image[0]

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
        blade_cli_path = _resolve_blade_cli_path()
        if blade_cli_path is not None:
            blade_cli_host = self._remap_to_host(blade_cli_path)
            if blade_cli_host is not None:
                blade_cli_str = str(blade_cli_host)
            else:
                blade_cli_source = resolve_mount_source(blade_cli_path, current_mounts)
                if running_in_container and blade_cli_source is None:
                    logger.warning(
                        "blade CLI 路径未出现在当前容器挂载中，跳过 sandbox CLI 注入: %s",
                        blade_cli_path,
                    )
                    blade_cli_str = ""
                else:
                    blade_cli_str = str(blade_cli_source or blade_cli_path)
            if blade_cli_str:
                volumes[blade_cli_str] = {"bind": BLADE_CLI_CONTAINER_PATH, "mode": "ro"}
        else:
            logger.warning(
                "blade CLI 二进制不存在，sandbox 内不会注入 blade 命令；请先运行 cd cli && make build"
            )
        if self._user_home_host_path is not None:
            # 用户文件目录挂载到 $HOME（/workspace/.home），与 blade-os 文件管理器共享
            volumes[str(self._user_home_host_path)] = {
                "bind": CONTAINER_AGENT_HOME,
                "mode": "rw",
            }
        elif self._is_persistent:
            assert self._user_id is not None
            volumes[_build_user_home_volume_name(self._user_id)] = {
                "bind": CONTAINER_HOME,
                "mode": "rw",
            }

        spec = build_sandbox_container_spec(self._config)
        env = spec.environment
        mem_limit, cpu_shares, storage_size = self._resource_limits()
        run_kwargs: dict[str, Any] = {
            "image": image,
            "detach": True,
            "name": self._build_container_name(sandbox_type),
            "user": spec.user,
            "volumes": volumes,
            "working_dir": spec.working_dir,
            "environment": env,
            "labels": {
                LABEL_SESSION: self._session_id,
                LABEL_TYPE: sandbox_type,
                LABEL_LAST_ACTIVE: str(time.time()),
                LABEL_PERSISTENT: "true" if self._is_persistent else "false",
                LABEL_USER_ID: self._user_id or "",
            },
            "command": "sleep infinity",
            "network_mode": "bridge",
            "extra_hosts": spec.extra_hosts,
            "mem_limit": mem_limit,
            "cpu_shares": cpu_shares,
            "pids_limit": self._config.pids_limit,
        }
        if self._storage_quota_supported(client):
            run_kwargs["storage_opt"] = {"size": storage_size}
        if port_bindings:
            run_kwargs["ports"] = {
                f"{container_port}/tcp": host_port
                for host_port, container_port in port_bindings
            }
        try:
            container = await _to_thread(
                client.containers.run,
                **run_kwargs,
            )
        except docker.errors.APIError as exc:
            if "storage_opt" in run_kwargs and "storage-opt" in str(exc).lower():
                logger.warning(
                    "storage_opt 被 Docker 拒绝（XFS 可能未开启 pquota），不带配额重试: %s",
                    exc,
                )
                run_kwargs.pop("storage_opt")
                try:
                    container = await _to_thread(
                        client.containers.run,
                        **run_kwargs,
                    )
                except docker.errors.ImageNotFound:
                    raise SandboxCreateError(
                        f"沙盒镜像 '{image}' 不存在，请先构建: docker build -t {image} <dockerfile-path>"
                    )
                except docker.errors.APIError as retry_exc:
                    raise SandboxCreateError(
                        f"创建容器失败 (image={image}): {retry_exc}"
                    ) from retry_exc
            elif "No such image" in str(exc) or isinstance(exc, docker.errors.ImageNotFound):
                raise SandboxCreateError(
                    f"沙盒镜像 '{image}' 不存在，请先构建: docker build -t {image} <dockerfile-path>"
                )
            else:
                raise SandboxCreateError(
                    f"创建容器失败 (image={image}): {exc}"
                ) from exc
        except docker.errors.ImageNotFound:
            raise SandboxCreateError(
                f"沙盒镜像 '{image}' 不存在，请先构建: docker build -t {image} <dockerfile-path>"
            )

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
        self._cache_image_digest(sandbox_type, container)

        logger.info(
            "容器已创建: id=%s, session=%s, type=%s, image=%s",
            container.short_id, self._session_id, sandbox_type, image,
        )
        return container

    def _build_container_name(self, sandbox_type: str) -> str:
        if self._is_persistent:
            assert self._user_id is not None
            return _build_persistent_container_name(self._user_id, sandbox_type)
        return _build_container_name(self._session_id, sandbox_type)

    def _resource_limits(self) -> tuple[str, int, str]:
        if self._is_persistent:
            return (
                self._config.persistent_mem_limit,
                self._config.persistent_cpu_shares,
                self._config.persistent_storage_size,
            )
        return (
            self._config.temp_mem_limit,
            self._config.temp_cpu_shares,
            self._config.temp_storage_size,
        )

    def _storage_quota_supported(self, client: Any) -> bool:
        try:
            info = client.info()
        except Exception:
            logger.warning("无法读取 Docker info，跳过容器磁盘配额")
            return False
        driver = str(info.get("Driver") or "").lower()
        status = {
            str(k).lower(): str(v).lower()
            for k, v in info.get("DriverStatus", []) or []
        }
        backing_fs = status.get("backing filesystem", "")
        # Docker 文档：--storage-opt size 仅支持 overlay2-over-xfs（pquota 挂载）。
        # btrfs 看似可行但实际 daemon 会拒绝，OrbStack/macOS 上典型为 btrfs，必须排除。
        supported = driver == "overlay2" and "xfs" in backing_fs
        if not supported:
            logger.warning(
                "当前 Docker storage driver 不支持容器磁盘配额，跳过 storage_opt: driver=%s backing_fs=%s",
                driver,
                backing_fs or "?",
            )
        return supported

    def _cache_image_digest(
        self,
        sandbox_type: str,
        container: docker.models.containers.Container,
    ) -> None:
        try:
            img = container.image
            digests = getattr(img, "attrs", {}).get("RepoDigests", [])
            self._image_digests[sandbox_type] = digests[0] if digests else img.id
        except Exception:
            self._image_digests[sandbox_type] = ""

    def _collect_env(self) -> dict[str, str]:
        env = collect_container_env(
            # HOME 指向 /workspace/.home（见 CONTAINER_AGENT_HOME 注释），让用户级安装持久且可读。
            home=CONTAINER_AGENT_HOME,
            prefixes=self._config.env_passthrough_prefixes,
            environ=os.environ,
            proxy_env_keys=set(PROXY_ENV_KEYS),
            rewrite_proxy=rewrite_loopback_proxy,
        )
        apply_package_registry_env(
            env,
            pip_index_url=self._config.pip_index_url,
            npm_config_registry=self._config.npm_config_registry,
        )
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

    def _sandbox_error(self, message: str) -> SandboxError:
        return SandboxError(message)

    # ------------------------------------------------------------------
    # 孤儿容器回收
    # ------------------------------------------------------------------

    @staticmethod
    async def reap_orphans(
        *,
        timeout_sec: int = 1800,
        grace_period_sec: int = 300,
        on_reap: Callable[[str], int | None | Awaitable[int | None]] | None = None,
    ) -> None:
        await _reap_orphans(
            timeout_sec=timeout_sec,
            grace_period_sec=grace_period_sec,
            read_last_active_func=read_last_active,
            on_reap=on_reap,
        )

    @staticmethod
    async def list_alive_session_ids() -> set[str]:
        """Return session ids that still have a blade sandbox container."""
        import docker

        try:
            client = docker.from_env()
            containers = await _to_thread(
                client.containers.list,
                filters={"label": LABEL_SESSION},
                all=True,
            )
        except Exception as exc:
            logger.warning("sandbox session 扫描失败: %s", exc)
            return set()
        return {
            str(container.labels.get(LABEL_SESSION))
            for container in containers
            if container.labels.get(LABEL_SESSION)
        }
