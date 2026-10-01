"""Docker 容器沙盒，实现 SandboxProvider + StreamingProvider + DepsInstallProvider。"""

from __future__ import annotations

import asyncio
import logging
import os
import tempfile
import time  # noqa: F401 - compatibility surface for tests monkeypatching docker.time
import uuid
from collections.abc import Callable, Sequence
from contextlib import AbstractContextManager, nullcontext
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Mapping

from ._docker_assets import SandboxAsset, put_assets_if_changed
from ._docker_threads import docker_to_thread, sandbox_support_to_thread
from .runner_history_guard import HistoryPathsForUser, idle_user_histories
from ._docker_file_daemon import (
    BAKED_AGENTS_MD_PATH,
    DAEMON_LOG_FILENAME,
    DAEMON_MOUNT_PATH,
    DAEMON_READY_TTL_SECONDS,
    DAEMON_SOCKET_FILENAME,
    DockerFileDaemonMixin,
)
from ._docker_persistent import (
    LABEL_PERSISTENT,
    LABEL_USER_ID,
    ResetResult,
    RestartResult,
    UpgradeResult,
    _persistent_container_locks,
    _persistent_deps_installed,
    locate_persistent_containers,
    persistent_container_lock,
    read_persistent_container_version,
    read_persistent_container_image,
    _image_tag,
    resolve_newest_local_sandbox_image,
    reset_user_computer,
    restart_user_computer,
    upgrade_user_computer,
)
from ._docker_helpers import (
    daemon_run_root_for_user,
    normalize_port_bindings,
)
from ._docker_provider_utils import (
    build_provider_container_name,
    collect_provider_env,
    resolve_blade_cli_binary,
)
from ._docker_agent_home import install_agent_home
from ._daemon_client import SandboxDaemonClient
from ._docker_appmirrord import APPMIRRORD_PORT, DockerAppmirrordMixin
from ._docker_browserd import BROWSERD_PORT, DockerBrowserdMixin
from ._docker_client import get_process_docker_client
from .io_limits import DockerIOLimitsMixin, SandboxIOLimits
from ._docker_deps import DockerDepsMixin
from ._docker_mount_validation import (
    CONTAINER_HOME,
    SKILLS_MOUNT_PATH,
    is_mount_start_error,
    persistent_container_mount_mismatch,
    persistent_container_mount_mismatch_detail,
    raise_on_persistent_home_mount_mismatch,
)
from ._docker_reaper import cleanup_legacy_containers, reap_orphans as _reap_orphans
from .port_lifecycle_lock import user_port_lifecycle_lock
from .._async_io import run_async_cancellation_safe
from ._docker_stats import (
    get_docker_client_stats,
)
from .docker_bg import DockerBackgroundMixin, read_last_active
from .docker_container_create import DockerContainerCreateMixin
from .docker_exec import DockerExecMixin
from ..container_paths import container_workspace_path
from blade_agent.core.protocols.execution import ExecuteResult
from .docker_runtime import (
    current_container_id,
    load_current_container_mounts,
    resolve_container_user,
    resolve_mount_source,
    resolve_host_bind_path,
    safe_resolve_dir,
)
from .local import DEFAULT_MAX_PIPE_CAPTURE_BYTES
from ..skills.builtin_source import builtin_skills_root


if TYPE_CHECKING:
    import docker.models.containers

    from blade_agent.core.events import EventHandler
logger = logging.getLogger(__name__)
# Docker 调用一律走专用线程池，不占默认 executor（聊天热路径也在那上面）。
# 名字保留为 _to_thread：测试按这个名字 monkeypatch。见 _docker_threads。
_to_thread = docker_to_thread


def _fallback_daemon_run_root(preferred: Path) -> Path:
    uid = getattr(os, "getuid", lambda: 0)()
    fallback_root = Path(tempfile.gettempdir()) / f"blade-agent-daemon-fallback-{uid}"
    fallback_root.mkdir(parents=True, exist_ok=True, mode=0o700)
    fallback_root.chmod(0o700)
    fallback = fallback_root / preferred.name
    fallback.mkdir(parents=True, exist_ok=True, mode=0o700)
    fallback.chmod(0o700)
    return fallback


def _prepare_daemon_run_root(user_id: str) -> Path:
    preferred = daemon_run_root_for_user(user_id)
    try:
        preferred.mkdir(parents=True, exist_ok=True, mode=0o700)
        preferred.chmod(0o700)
        return preferred
    except OSError as exc:
        fallback = _fallback_daemon_run_root(preferred)
        logger.warning(
            "daemon 运行目录不可用，改用安全临时目录: preferred=%s fallback=%s error=%s",
            preferred,
            fallback,
            exc,
        )
        return fallback


__all__ = [
    "DockerSandboxProvider",
    "BAKED_AGENTS_MD_PATH",
    "CONTAINER_HOME",
    "DAEMON_LOG_FILENAME",
    "DAEMON_MOUNT_PATH",
    "DAEMON_READY_TTL_SECONDS",
    "DAEMON_SOCKET_FILENAME",
    "LABEL_PERSISTENT",
    "LABEL_USER_ID",
    "SKILLS_MOUNT_PATH",
    "current_container_id",
    "get_docker_client_stats",
    "load_current_container_mounts",
    "resolve_mount_source",
    "safe_resolve_dir",
    "ResetResult",
    "RestartResult",
    "SandboxCommError",
    "SandboxConfig",
    "SandboxCreateError",
    "SandboxDaemonClient",
    "SandboxError",
    "SandboxResourceLimits",
    "UpgradeResult",
    "_persistent_container_locks",
    "_persistent_deps_installed",
    "read_persistent_container_version",
    "persistent_container_lock",
    "read_persistent_container_image",
    "read_last_active",
    "resolve_newest_local_sandbox_image",
    "reset_user_computer",
    "restart_user_computer",
    "upgrade_user_computer",
]

LABEL_SESSION = "blade.session_id"
LABEL_TYPE = "blade.sandbox_type"
LABEL_LAST_ACTIVE = "blade.last_active"


@dataclass
class SandboxConfig:
    """Docker 沙盒配置。"""

    io_limits: SandboxIOLimits | None = None
    io_limits_provider: Callable[[], SandboxIOLimits | None] | None = field(
        default=None, repr=False
    )
    image: str = "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:latest"
    session_cleanup_timeout_sec: int = 1800
    orphan_grace_period_sec: int = 300
    pip_index_url: str = ""
    npm_config_registry: str = ""
    daemon_enabled: bool = False
    temp_mem_limit: str = "768m"
    temp_cpu_shares: int = 512
    temp_storage_size: str = "5G"
    persistent_mem_limit: str = "8g"
    persistent_cpu_shares: int = 1024
    persistent_storage_size: str = "8G"
    pids_limit: int = 2048
    #: 单个沙盒的 CPU 硬上限：取「宿主核数 × cpu_limit_ratio」并按 cpu_limit_max_cores 封顶。
    #: cpu_shares 只是 cgroup 竞争时的相对权重，挡不住沙盒里一个死循环吃满所有核心——后端
    #: 和其他用户的沙盒会一起被饿死，用户看到的现象就是整个产品卡住。ratio 或封顶值 <= 0
    #: 表示不设硬上限。
    cpu_limit_ratio: float = 0.5
    cpu_limit_max_cores: float = 4.0
    #: 浏览器镜像给沙盒应用的 seccomp 设置（写入 security_opt: seccomp=<值>）。
    #: 空串=不改（用 daemon 默认）。默认 "unconfined"：宿主 Docker 20.10.9 + 新内核代际
    #: 错配下，任何活跃 seccomp 过滤器都会 EPERM 拒掉 glibc 的线程创建 syscall，Chrome/node
    #: 起不来；根治是升级宿主 Docker≥23（届时可把此值换成正规 profile 路径）。
    browser_seccomp: str = "unconfined"
    #: 浏览器登录态持久化（默认关）。开启后 browserd 的 Chrome profile 指向
    #: /root/.blade/browser-profile——持久沙盒的 /root 挂用户持久卷（用户在 blade-os
    #: 的家目录），登录态跨会话/跨容器重建保留；临时沙盒该路径随容器销毁，无副作用。
    browser_persist_profile: bool = False
    #: 持久 profile 有效期（Go duration，如 "168h"），从首次创建起算，超龄整目录清除
    #: 重建；空/0 = 永不过期（不推荐）。
    browser_profile_ttl: str = "168h"
    #: 每条 PIPE 原始捕获字节上限（与 SANDBOX_MAX_PIPE_CAPTURE_BYTES 对齐）。
    max_pipe_capture_bytes: int = DEFAULT_MAX_PIPE_CAPTURE_BYTES
    env_passthrough_prefixes: list[str] = field(
        default_factory=lambda: [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "NO_PROXY",
            "http_proxy",
            "https_proxy",
            "no_proxy",
        ]
    )


@dataclass(frozen=True)
class SandboxResourceLimits:
    """管理员在「设置 → 运行时」里可调的沙盒资源上限。

    单独一个对象而不是挂在 EngineConfig 上：管理员保存模型配置时
    ``apply_model_configs`` 会整体替换 Engine 的 EngineConfig，而替换用的基线是
    启动时的配置——沙盒限制放上去会在下一次保存模型配置时被静默改回启动值。

    默认值与 :class:`SandboxConfig` 保持一致，代表「管理员没配过」。
    """

    max_active_sessions_per_user: int = 16
    io_limits: SandboxIOLimits | None = None
    persistent_mem_limit: str = SandboxConfig.persistent_mem_limit
    persistent_storage_size: str = SandboxConfig.persistent_storage_size
    temp_mem_limit: str = SandboxConfig.temp_mem_limit
    temp_storage_size: str = SandboxConfig.temp_storage_size
    cpu_limit_max_cores: float = SandboxConfig.cpu_limit_max_cores
    pids_limit: int = SandboxConfig.pids_limit


class SandboxError(Exception):
    """沙盒错误基类。"""


class SandboxCreateError(SandboxError):
    """容器创建失败。"""


class SandboxCommError(SandboxError):
    """Docker daemon 通信失败。"""


class DockerSandboxProvider(
    DockerIOLimitsMixin,
    DockerFileDaemonMixin,
    DockerBackgroundMixin,
    DockerContainerCreateMixin,
    DockerBrowserdMixin,
    DockerAppmirrordMixin,
    DockerDepsMixin,
    DockerExecMixin,
):
    """Docker 容器沙盒 provider。"""

    CONTAINER_SESSION_DIR: str = ""

    def __init__(
        self,
        root: Path,
        *,
        bg_logs_dir: Path | None = None,
        skills_root: Path | None = None,
        builtin_skills_source_root: Path | None = None,
        image: str = "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:latest",
        event_handler: EventHandler | None = None,
        session_id: str = "",
        max_output_bytes: int = 100 * 1024,
        config: SandboxConfig | None = None,
        user_id: str | None = None,
        git_user_name: str | None = None,
        is_persistent: bool = True,
        port_bindings: Sequence[Any] | Mapping[int, int] | None = None,
        port_bindings_resolver: Callable[[], Sequence[Any]] | None = None,
        port_lock_root: Path | None = None,
        user_home_host_path: Path | None = None,
        home_mount_policy_check: Callable[[], None] | None = None,
        home_mount_policy_guard: Callable[[], AbstractContextManager[None]] | None = None,
        browser_auth_resolver: Callable[[], Mapping[str, Any]] | None = None,
        daemon_token_resolver: Callable[[str], str] | None = None,
        history_paths_for_user: HistoryPathsForUser | None = None,
        extra_app_mounts: Sequence[tuple[str, str]] | None = None,
        session_version_recorder: Callable[[str], None] | None = None,
    ) -> None:
        self._root = root.resolve()
        self._user_home_host_path = user_home_host_path
        self._home_mount_policy_check = home_mount_policy_check
        self._home_mount_policy_guard = home_mount_policy_guard
        self._validate_workspace_root(self._root)
        self._root.mkdir(parents=True, exist_ok=True)
        self._session_id = session_id or f"session-{uuid.uuid4().hex[:12]}"
        if is_persistent and user_home_host_path is not None:
            self._session_root = user_home_host_path
            self._bg_logs_root = (
                bg_logs_dir.resolve()
                if bg_logs_dir is not None
                else (
                    user_home_host_path
                    / ".blade"
                    / "runtime"
                    / self._session_id
                    / "bg_logs"
                ).resolve()
            )
        else:
            self._session_root = self._root.parent
            self._bg_logs_root = (
                bg_logs_dir.resolve()
                if bg_logs_dir is not None
                else (self._root / ".agent" / "bg_tasks").resolve()
            )
        self._skills_root = skills_root.resolve() if skills_root is not None else None
        # 通用应用挂载（如未来某个用户的 AFSIM 目录）：由调用方显式传入，代码里不查表
        # 决定"谁该挂什么"——见 docs/specs/260721-generic-gui-app-mirror/requirements-wp2-wp3.md
        # 需求 3。默认空，行为与现状完全一致。
        self._extra_app_mounts: tuple[tuple[str, str], ...] = (
            tuple(extra_app_mounts) if extra_app_mounts else ()
        )
        self._bg_logs_root.mkdir(parents=True, exist_ok=True)
        self._image = image
        self.event_handler = event_handler
        self.CONTAINER_SESSION_DIR = self._container_workspace_path()
        self._max_output_bytes = max_output_bytes
        self._config = config or SandboxConfig(image=image)
        # Engine/session APIs require a real user_id. Keep a deterministic
        # low-level fallback for isolated provider tests and embedders that
        # construct the provider directly.
        self._user_id = user_id or f"session-{self._session_id}"
        self._git_user_name = git_user_name
        # Temporary callers (for example operations analytics) explicitly opt
        # out of the durable per-user container lifecycle.  Keep the flag on
        # the provider so the normal create/stop paths apply the matching
        # resource limits, names and cleanup semantics.
        self._is_persistent = bool(is_persistent)
        self._port_bindings = normalize_port_bindings(port_bindings)
        self._port_bindings_resolver = port_bindings_resolver
        self._port_lock_root = port_lock_root or self._root
        self._browser_auth_resolver = browser_auth_resolver
        self._daemon_token_resolver = daemon_token_resolver
        self._history_paths_for_user = history_paths_for_user
        self._session_version_recorder = session_version_recorder
        # Record the image selected for this session's first container-ready
        # event only. Later ensure/rebuild calls belong to the runtime-version
        # lifecycle and must not rewrite the creation-time session snapshot.
        self._session_version_recorded = False
        self._id = f"docker-{uuid.uuid4().hex[:12]}"

        # 容器池
        self._containers: dict[str, docker.models.containers.Container] = {}
        self._container_locks: dict[str, asyncio.Lock] = {}
        self._container_ids: dict[str, str] = {}  # sandbox_type → 当前容器 id
        self._deps_installed: set[tuple[str, str, str, str]] = (
            set()
        )  # (container_id, image_digest, sandbox_type, cache_key)
        self._image_digests: dict[str, str] = {}  # sandbox_type → image digest
        self._background_run_nonces: dict[str, str] = {}
        self._last_known_background_status: dict[str, dict[str, Any] | None] = {}
        self._bg_streams: dict[str, Any] = {}
        self._max_bg_output_lines: int = 500
        self._background_tasks: set[asyncio.Task[Any]] = set()
        self._docker_client: Any = None
        self._docker_info_cache: tuple[float, Mapping[str, Any] | None] | None = None
        self._health_cache: dict[str, tuple[float, bool]] = {}
        self._cached_agents_md: str | None = None
        self._agents_md_lock = asyncio.Lock()
        self._agents_md_missing = False
        self._temp_agent_home_ready = False
        self._temp_agent_home_lock = asyncio.Lock()
        self._daemon_ready_containers: set[str] = set()
        self._daemon_ready_until: dict[str, float] = {}
        self._daemon_clients: dict[str, SandboxDaemonClient] = {}
        self._heartbeat_last_flushed_at: dict[str, float] = {}
        self._heartbeat_pending_flushes: dict[str, asyncio.Task[None]] = {}
        if self._user_home_host_path is not None:
            self._daemon_run_root = (
                self._user_home_host_path / ".blade" / "runtime" / "daemon"
            ).resolve()
            self._daemon_run_root.mkdir(parents=True, exist_ok=True)
            self._container_daemon_run_root = "/root/.blade/runtime/daemon"
        else:
            self._daemon_run_root = _prepare_daemon_run_root(self._user_id)
            self._container_daemon_run_root = DAEMON_MOUNT_PATH
        builtin_source = builtin_skills_source_root or builtin_skills_root()
        self._builtin_skills_source_root = (
            builtin_source.resolve() if builtin_source is not None else None
        )

    def _container_workspace_path(self) -> str:
        user_home = self._user_home_host_path
        if user_home is not None:
            try:
                relative = self._root.relative_to(user_home.resolve())
            except ValueError:
                pass
            else:
                return (
                    CONTAINER_HOME
                    if relative == Path(".")
                    else f"{CONTAINER_HOME}/{relative.as_posix()}"
                )
        return container_workspace_path(self._session_id)

    async def probe_existing_container(
        self, command: str, *, cwd: str = ".", env: Mapping[str, str] | None = None
    ) -> tuple[str, ExecuteResult | None]:
        """Run a read-only probe in an already-running container.

        Unlike ``run_command``, this never calls the container ensure/start path.
        It is used by background reconciliation where waking an idle sandbox would
        defeat the orphan reaper.
        """
        import docker.errors

        container = self._containers.get("default")
        if container is None:
            try:
                container = await _to_thread(
                    self._get_client().containers.get,
                    self._build_container_name("default"),
                )
            except docker.errors.NotFound:
                return "stopped", None
            except Exception:
                logger.debug("读取现有沙盒容器失败", exc_info=True)
                return "unknown", None
            self._containers["default"] = container
        try:
            await _to_thread(container.reload)
            if getattr(container, "status", None) != "running":
                return "stopped", None
            workdir = self.CONTAINER_SESSION_DIR if cwd in {"", "."} else cwd
            result = await _to_thread(
                container.exec_run,
                ["/bin/sh", "-lc", command],
                workdir=workdir,
                environment=dict(env or {}),
                demux=False,
            )
        except (docker.errors.NotFound, OSError):
            return "unknown", None
        except Exception:
            logger.debug("现有沙盒探测失败", exc_info=True)
            return "unknown", None
        output = result.output
        if isinstance(output, bytes):
            output = output.decode("utf-8", errors="replace")
        return "running", ExecuteResult(output=str(output or ""), exit_code=result.exit_code)

    def _validate_workspace_root(self, resolved: Path) -> None:
        """Never use the read-only global builtin-skill mount as a project cwd."""
        if self._user_home_host_path is None:
            return
        agents_root = (self._user_home_host_path / ".agents").resolve()
        try:
            resolved.relative_to(agents_root)
        except ValueError:
            return
        raise ValueError("工作目录不能位于全局内置技能目录")

    # ------------------------------------------------------------------
    # Docker client（延迟初始化）
    # ------------------------------------------------------------------

    def _get_client(self) -> Any:
        if self._docker_client is None:
            try:
                import docker.errors
            except ImportError as exc:
                raise SandboxCreateError(
                    "Blade Agent 需要 docker 包。请安装: pip install blade-agent-host[sandbox]"
                ) from exc
            try:
                self._docker_client = get_process_docker_client()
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

    def rebind_workspace(self, root: Path, workspace_path: str) -> None:
        """Move the provider's logical cwd without replacing its sandbox state."""
        del workspace_path
        resolved = root.resolve()
        if self._user_home_host_path is not None:
            try:
                resolved.relative_to(self._user_home_host_path.resolve())
            except ValueError as exc:
                raise ValueError("工作目录不在当前用户 Home 下") from exc
            self._validate_workspace_root(resolved)
        elif resolved != self._root:
            raise ValueError("当前沙盒未挂载用户 Home，不能切换工作目录")
        self._root = resolved
        self.CONTAINER_SESSION_DIR = self._container_workspace_path()

    async def start(self) -> None:
        """Provider 级准备。不预创建容器，保持懒创建语义。"""
        # 懒创建：容器仅在首次 _ensure_container 时创建

    async def stop(self) -> None:
        """停止并移除该 session 的所有容器。

        先逐个删除容器，删除成功后才从状态中移除。
        删除失败的容器保留在 _containers 中，由 reap_orphans 兜底。
        """
        import docker.errors

        try:
            if not self._is_persistent:
                # A different HTTP worker may have created this batch's sandbox.
                client = await _to_thread(self._get_client)
                containers = await _to_thread(client.containers.list, all=True, filters={"label": [
                    f"{LABEL_SESSION}={self._session_id}", f"{LABEL_PERSISTENT}=false",
                ]})
                for container in containers:
                    sandbox_type = str((container.labels or {}).get(LABEL_TYPE) or "")
                    await _to_thread(self._validate_temporary_container, container, sandbox_type)
                    self._containers[sandbox_type] = container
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
                    try:
                        await _to_thread(container.remove, force=True)
                    except docker.errors.NotFound:
                        pass  # Another cleanup worker already removed this exact container.
                    logger.info(
                        "已停止容器: id=%s, session=%s, type=%s",
                        container.short_id,
                        self._session_id,
                        sandbox_type,
                    )
                    # 删除成功，清理该类型的状态
                    del self._containers[sandbox_type]
                    self._container_ids.pop(sandbox_type, None)
                    self._container_locks.pop(sandbox_type, None)
                    self._deps_installed = {
                        entry
                        for entry in self._deps_installed
                        if entry[2] != sandbox_type
                    }
                    self._image_digests.pop(sandbox_type, None)
                except Exception as exc:
                    logger.warning(
                        "停止容器 %s 失败，保留跟踪以便 reap_orphans 兜底: %s",
                        container.short_id,
                        exc,
                    )
        finally:
            await self._close_daemon_clients()
            # Docker client is process-shared; do not close it per provider.

    async def disconnect(self) -> None:
        """Release provider resources without closing the process-shared client."""
        await self._close_daemon_clients()

    def _validate_temporary_container(self, container: Any, sandbox_type: str) -> None:
        """Never adopt or remove another runtime under a matching Docker name."""
        labels = container.labels or {}
        if (container.name != self._build_container_name(sandbox_type)
                or labels.get(LABEL_SESSION) != self._session_id
                or labels.get(LABEL_PERSISTENT) != "false"
                or labels.get(LABEL_TYPE) != sandbox_type):
            raise SandboxCreateError("临时分析沙盒身份不匹配")
        if self._user_home_host_path is not None:
            expected = {CONTAINER_HOME: str(resolve_host_bind_path(
                self._user_home_host_path, self._get_client(), "user_home_host_path",
            ))}
        else:
            root = resolve_host_bind_path(self._root, self._get_client(), "workspace")
            expected = {
                str(Path(self.CONTAINER_SESSION_DIR).parent): str(root.parent),
                CONTAINER_HOME: str(root / ".root"),
            }
        mounts = {item.get("Destination"): item for item in container.attrs.get("Mounts", [])}
        if any(mounts.get(path, {}).get("Source") != source
               or mounts.get(path, {}).get("RW") is not True for path, source in expected.items()):
            raise SandboxCreateError("临时分析沙盒工作区挂载不匹配")

    # ------------------------------------------------------------------
    # 容器生命周期
    # ------------------------------------------------------------------

    async def _ensure_container(
        self,
        sandbox_type: str = "default",
        *,
        force: bool = False,
    ) -> docker.models.containers.Container:
        """获取或创建指定类型的容器。per-type asyncio.Lock 保护。

        ``force=True`` 透传给缓存命中快路径里的 browserd 存活确认，绕开它自己
        的 TTL 缓存（见 ``_ensure_browserd_alive``）——调用方（如浏览器自愈）
        已经实测到 browserd 拒绝了现有 token，此时"最近探活过就跳过"这个假设
        对 browserd 不成立，即使容器本身健康也要强制重新发布端口/token。
        """
        return await self._ensure_persistent_container(sandbox_type, force=force)

    async def validate_persistent_home_mount(
        self,
    ) -> None:
        """Fail before lifecycle operations if an existing container owns another HOME."""
        client = self._get_client()
        containers, error_msg = await locate_persistent_containers(
            self._user_id or "", client
        )
        if error_msg is not None:
            raise SandboxCreateError(error_msg)
        for container in containers or []:
            labels = getattr(container, "labels", None) or {}
            sandbox_type = str(labels.get(LABEL_TYPE) or "default")
            mismatch = await _to_thread(
                persistent_container_mount_mismatch_detail,
                self,
                container,
                sandbox_type,
                SandboxCreateError,
            )
            raise_on_persistent_home_mount_mismatch(
                mismatch,
                container,
                self._build_container_name(sandbox_type),
                SandboxCreateError,
            )

    async def _find_existing_session_container(
        self,
        sandbox_type: str,
    ) -> docker.models.containers.Container | None:
        """Find a live container for this non-persistent session after backend restart.

        Non-persistent container names intentionally include a random suffix, so a
        restarted backend cannot look them up by name. If an old container is
        still alive, creating a new one can fail with "port is already allocated".
        Re-adopting the labelled container preserves the running workspace and
        lets new background tasks execute in the same sandbox.
        """
        client = self._get_client()
        filters = {
            "label": [
                f"{LABEL_SESSION}={self._session_id}",
                f"{LABEL_TYPE}={sandbox_type}",
            ],
        }
        try:
            containers = await _to_thread(
                client.containers.list, all=True, filters=filters
            )
        except Exception:
            logger.debug(
                "查找已有容器失败: session=%s, type=%s",
                self._session_id,
                sandbox_type,
                exc_info=True,
            )
            return None
        for candidate in containers:
            if getattr(candidate, "status", None) == "running":
                return candidate
        return None

    async def _ensure_persistent_container(
        self,
        sandbox_type: str,
        *,
        force: bool = False,
    ) -> docker.models.containers.Container:
        assert self._user_id is not None
        import docker.errors

        name = self._build_container_name(sandbox_type)
        lock = persistent_container_lock(self._user_id, sandbox_type)
        async with lock, user_port_lifecycle_lock(self._port_lock_root, self._user_id):
            if self._home_mount_policy_check is not None:
                await sandbox_support_to_thread(self._home_mount_policy_check)
            created_and_initialized = False
            container = self._containers.get(sandbox_type)
            if container is not None and await self._is_healthy(container):
                await self._ensure_persistent_resource_limits(container)
                # appmirrord 的实例身份必须先于任何会解析会话环境的步骤对账。
                # browserd 认证刷新会间接登记 appmirrord session token；若 daemon
                # 已重启，先登记再按 boot_id 失效会让 daemon 留着宿主已删除的值，
                # 后续新 token 永久撞 409。
                await self._ensure_appmirrord_alive(
                    container, sandbox_type, force=force
                )
                # 缓存命中快路径原本完全跳过 _ensure_browserd：功能开关后打开的
                # 存量沙盒拿不到注入、browserd 被 OOM 杀掉后也无人自愈。这里做
                # 带 TTL 的轻量存活确认，掉了才走一次幂等的 _ensure_browserd。
                # force=True（浏览器自愈）时绕开这层 TTL——已经实测到 token 被拒，
                # "刚探活过"不代表 token 还有效，见 _ensure_browserd_alive 的 force 说明。
                await self._ensure_browserd_alive(container, sandbox_type, force=force)
                self._record_session_container_version(container)
                return container

            client = self._get_client()
            # 复用路径下面会把没在跑的容器 start() 起来——之后 container.status 恒为
            # running，不能拿来判断"这个容器本来是不是活跃的"。这里在 start() 之前
            # 就把原始状态存下来，port-rebuild 判定要用这份快照，不能用 start 后的值。
            container_was_running = False
            try:
                container = await _to_thread(client.containers.get, name)
                if not self._is_persistent:
                    await _to_thread(self._validate_temporary_container, container, sandbox_type)
                container_was_running = container.status == "running"
                # Keep the historical module-level predicate as the first gate:
                # embedders and tests monkeypatch it to disable mount validation.
                # Once it reports a mismatch, collect the structured reason used
                # to distinguish legacy skills from unsafe mount drift.
                mount_mismatch = (
                    persistent_container_mount_mismatch_detail(
                        self, container, sandbox_type, SandboxCreateError
                    )
                    if persistent_container_mount_mismatch(
                        self, container, sandbox_type, SandboxCreateError
                    )
                    else None
                )
                if mount_mismatch is not None:
                    # Containers created before builtin skills became a read-only
                    # bind mount have the skills directory in their writable layer.
                    # Keep a running legacy container alive and migrate it after it
                    # reaches a safe (stopped) window.  The directory is still a
                    # valid, writable skill root, and killing it here would also
                    # kill unrelated foreground/background work.
                    raise_on_persistent_home_mount_mismatch(
                        mount_mismatch,
                        container,
                        name,
                        SandboxCreateError,
                    )
                    if (
                        container.status == "running"
                        and mount_mismatch.is_legacy_copy_only_skills
                    ):
                        logger.warning(
                            "持久沙盒容器 %s 使用旧的 copy-only skills 目录，"
                            "延迟到容器停止后迁移 (user=%s, type=%s)",
                            container.id or container.short_id or name,
                            self._user_id,
                            sandbox_type,
                        )
                    elif container.status == "running":
                        old_id = container.id or container.short_id or name
                        raise SandboxCreateError(
                            "持久沙盒容器挂载发生不安全漂移，当前仍在运行，"
                            f"等待安全窗口后再迁移: {old_id}"
                        )
                    else:
                        old_id = container.id or container.short_id or name
                        logger.warning(
                            "持久沙盒容器 %s 的挂载已过期，自动移除后重建 "
                            "(user=%s, type=%s, status=%s)",
                            old_id,
                            self._user_id,
                            sandbox_type,
                            container.status,
                        )
                        container, created_and_initialized = await self._replace_stale_persistent_container(
                            container, sandbox_type, old_id, name
                        )
                if container.status != "running":
                    try:
                        await _to_thread(container.start)
                        await _to_thread(container.reload)
                    except docker.errors.APIError as exc:
                        if not is_mount_start_error(exc):
                            raise
                        old_id = container.id or container.short_id or name
                        logger.warning(
                            "持久沙盒容器 %s 启动时挂载失败，移除后重建 (user=%s, type=%s): %s",
                            old_id,
                            self._user_id,
                            sandbox_type,
                            exc,
                        )
                        container, created_and_initialized = await self._replace_stale_persistent_container(
                            container, sandbox_type, old_id, name
                        )
            except docker.errors.NotFound:
                (
                    container,
                    created_and_initialized,
                ) = await self._create_persistent_container_with_retry(
                    sandbox_type, name, port_locked=True
                )

            needs_browserd_rebuild = self._needs_browserd_port_rebuild(
                container, sandbox_type
            )
            needs_appmirrord_rebuild = self._needs_appmirrord_port_rebuild(
                container, sandbox_type
            )
            needs_runner_rebuild = self._needs_runner_daemon_port_rebuild(container, sandbox_type)
            if (
                not created_and_initialized
                and not container_was_running
                and (needs_browserd_rebuild or needs_appmirrord_rebuild or needs_runner_rebuild)
            ):
                # 复用的持久容器是本功能（browserd 端口映射开关，或本次 appmirrord 无条件
                # 注入）上线前建的、缺对应端口映射。端口映射只能在创建时定，原地 self-heal
                # 补不上（落盘步骤会因无映射而空转，代理永远 503）。重建一次容器——卷挂载的
                # /root 用户数据随卷保留，等同一次冷启动；重建后新容器带映射，后续复用不再触发。
                # 只在容器「本来就没在跑」（container_was_running，start() 之前的快照，
                # 不能用 start 后恒为 running 的 container.status）时才重建：如果它本来
                # 就在运行，里面可能有用户正在跑的 dev server/后台进程，
                # _remove_stale_persistent_container 是 force=True 强杀，为了补一个端口
                # 映射把这些活活杀掉不划算——宁可这次复用先不带 browser/appmirrord 镜像
                # （下次容器自然重启/停止后再补），也不能强杀活跃容器。
                old_id = container.id or container.short_id or name
                missing = [
                    label
                    for label, needed in (
                        ("browserd 9223", needs_browserd_rebuild),
                        ("appmirrord 9224", needs_appmirrord_rebuild),
                        ("runner daemon 9225", needs_runner_rebuild),
                    )
                    if needed
                ]
                logger.warning(
                    "持久容器 %s 缺 %s 端口映射（功能上线前所建），重建一次 (user=%s, type=%s)",
                    old_id,
                    "/".join(missing),
                    self._user_id,
                    sandbox_type,
                )
                container, created_and_initialized = await self._replace_stale_persistent_container(
                    container, sandbox_type, old_id, name
                )

            if not created_and_initialized:
                await self._ensure_persistent_resource_limits(container)
                await self._install_sandbox_cli_assets(container)
                # 复用已存在的持久容器时刷新全局 agent home；新建路径已在
                # _create_container 中完成全部初始化，不再重复 put_archive/exec。
                await install_agent_home(
                    container,
                    user_id=self._user_id,
                    user_name=self._git_user_name,
                )
                await self._ensure_daemon_started(container)
                # 持久沙盒跨会话/跨后端重启复用：browserd 进程会随容器重启/OOM 丢失，
                # 这里 self-heal 重新注入+启动（幂等）。容器带 9223 映射（新建的、或上面
                # 刚重建的），代理能连到。
                await self._ensure_browserd(container, sandbox_type)
                # 同上：appmirrord 无条件注入，持久沙盒复用时同样要 self-heal（幂等）。
                await self._ensure_appmirrord(container, sandbox_type)
            container_id: str = container.id or container.short_id or ""
            self._containers[sandbox_type] = container
            self._container_ids[sandbox_type] = container_id
            await _to_thread(self._cache_image_digest, sandbox_type, container)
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
            self._record_session_container_version(container)
            return container

    def _record_session_container_version(self, container: Any) -> None:
        recorder = self._session_version_recorder
        if recorder is None or self._session_version_recorded:
            return
        try:
            image = ((getattr(container, "attrs", {}) or {}).get("Config") or {}).get(
                "Image"
            )
            tag = _image_tag(str(image)) if image else None
            if tag:
                recorder(tag)
                self._session_version_recorded = True
        except Exception:
            logger.debug("记录沙盒镜像版本失败", exc_info=True)

    def _clear_persistent_container_state(
        self, sandbox_type: str, container_id: str
    ) -> None:
        self._containers.pop(sandbox_type, None)
        self._container_ids.pop(sandbox_type, None)
        self._image_digests.pop(sandbox_type, None)
        for key in list(_persistent_deps_installed):
            if key[0] == container_id:
                _persistent_deps_installed.remove(key)

    def _post_host_resources(
        self,
        container: docker.models.containers.Container,
        resources: Mapping[str, Any],
    ) -> None:
        """Set HostConfig resource fields through the Engine API.

        docker-py's ``update_container`` filters keyword arguments against a
        fixed whitelist that has neither ``pids_limit`` nor ``nano_cpus``, so
        passing them raises TypeError before any request goes out. The Engine
        endpoint itself accepts the fields, so the payload goes there directly.
        """
        client = container.client
        if client is None:
            raise SandboxCreateError("容器缺少 Docker 客户端，无法更新资源限制")
        api: Any = client.api
        api._raise_for_status(
            api._post_json(
                api._url("/containers/{0}/update", container.id),
                data=dict(resources),
            )
        )

    def _desired_host_resources(self, info: Mapping[str, Any] | None) -> dict[str, int]:
        """复用持久容器时应该达到的 HostConfig 资源限制。

        字段名用 Engine API 的大写形式，方便直接和 `container.attrs["HostConfig"]` 比对。
        """
        from docker.utils import parse_bytes

        mem_limit, _cpu_shares, _storage_size = self._resource_limits()
        mem_bytes = int(parse_bytes(mem_limit))
        resources: dict[str, int] = {
            "Memory": mem_bytes,
            # 与 Memory 相等即禁用 swap，见 docker_container_create 里 memswap_limit 的说明。
            "MemorySwap": mem_bytes,
            "PidsLimit": self._config.pids_limit,
        }
        nano_cpus = self._cpu_nano_limit(info)
        if nano_cpus is not None:
            resources["NanoCpus"] = nano_cpus
        return resources

    async def _ensure_persistent_resource_limits(
        self,
        container: docker.models.containers.Container,
    ) -> None:
        """Apply the configured resource limits to a reused persistent container.

        Persistent containers outlive config changes: one created before a limit
        existed keeps running without it until someone deletes the container, so
        the fix has to reach existing containers, not just new ones.

        A limit we fail to apply is a weaker resource guard, not a broken
        sandbox: the container keeps its previous limits and stays usable, and
        tenant isolation does not depend on these values. Refusing to hand out
        the sandbox instead would take every command down with it, which is
        what happened to deployments whose containers predate a limit change.
        """
        await self._ensure_io_limits(container)
        try:
            info = await self._read_docker_info(self._get_client())
            desired = self._desired_host_resources(info)
        except Exception:
            logger.warning("无法计算沙盒资源限制，沿用容器当前限制", exc_info=True)
            return

        current = container.attrs.get("HostConfig") or {}
        drift = {
            field_name: value
            for field_name, value in desired.items()
            if current.get(field_name) != value
        }
        if not drift:
            return

        container_id = container.id or container.short_id or "unknown"
        try:
            await _to_thread(self._post_host_resources, container, desired)
            await _to_thread(container.reload)
        except Exception:
            logger.warning(
                "更新持久沙盒容器 %s 的资源限制失败，继续使用当前限制 %s",
                container_id,
                {field_name: current.get(field_name) for field_name in drift},
                exc_info=True,
            )
            return

        applied = container.attrs.get("HostConfig") or {}
        ignored = {
            field_name: applied.get(field_name)
            for field_name, value in desired.items()
            if applied.get(field_name) != value
        }
        if ignored:
            logger.warning(
                "持久沙盒容器 %s 的部分资源限制未生效: expected=%s, actual=%s",
                container_id,
                {field_name: desired[field_name] for field_name in ignored},
                ignored,
            )
            return
        logger.info(
            "已更新持久沙盒容器 %s 的资源限制: %s -> %s",
            container_id,
            {field_name: current.get(field_name) for field_name in drift},
            drift,
        )

    def _needs_browserd_port_rebuild(
        self,
        container: docker.models.containers.Container,
        sandbox_type: str = "default",
    ) -> bool:
        """复用的 default 容器没有 browserd 9223 端口映射时返回 True
        （功能上线前所建的存量容器需重建一次才能被后端代理连到）。

        只对 default 沙盒判定：browserd 只为 default 发布，非 default（skill 专用容器）
        本就不该有 9223 映射——不排除的话会把它无谓重建、丢掉里面装好的依赖/正在跑的活，
        而重建出的端口对非 default 又是无用的（_ensure_browserd 对非 default 直接返回）。"""
        if sandbox_type != "default":
            return False
        try:
            bindings = (container.attrs.get("HostConfig") or {}).get(
                "PortBindings"
            ) or {}
        except Exception:
            return False
        return f"{BROWSERD_PORT}/tcp" not in bindings

    def _needs_appmirrord_port_rebuild(
        self,
        container: docker.models.containers.Container,
        sandbox_type: str = "default",
    ) -> bool:
        """复用的 default 容器没有 appmirrord 9224 端口映射时返回 True（本次改动上线
        前所建的存量容器需重建一次才能被后端代理连到）。跟 _needs_browserd_port_rebuild
        的唯一区别：appmirrord 无条件注入，不判断任何配置开关。"""
        if sandbox_type != "default":
            return False
        try:
            bindings = (container.attrs.get("HostConfig") or {}).get(
                "PortBindings"
            ) or {}
        except Exception:
            return False
        return f"{APPMIRRORD_PORT}/tcp" not in bindings

    async def _replace_stale_persistent_container(
        self, container: Any, sandbox_type: str, container_id: str, name: str,
    ) -> tuple[Any, bool]:
        # The user lifecycle lock is already held by ensure. Keep every session
        # guard until both removal and replacement initialization actually end.
        async with idle_user_histories(self._user_id, self._history_paths_for_user) as idle:
            if not idle:
                raise SandboxCreateError("会话仍在使用电脑，暂时无法重建运行环境")
            async def replace() -> tuple[Any, bool]:
                await self._remove_stale_persistent_container(container, sandbox_type, container_id)
                return await self._create_persistent_container_with_retry(sandbox_type, name, port_locked=True)
            return await run_async_cancellation_safe(replace())

    async def _remove_stale_persistent_container(
        self,
        container: docker.models.containers.Container,
        sandbox_type: str,
        container_id: str,
    ) -> None:
        import docker.errors

        try:
            await _to_thread(container.remove, force=True)
        except docker.errors.NotFound:
            logger.debug("持久沙盒容器 %s 已不存在，继续重建", container_id)
        self._clear_persistent_container_state(sandbox_type, container_id)

    async def _create_persistent_container_with_retry(
        self,
        sandbox_type: str,
        name: str,
        *, port_locked: bool = False,
    ) -> tuple[docker.models.containers.Container, bool]:
        """创建持久容器；遇到 name Conflict（并发竞态）时回退到 get(name) 复用。

        Docker name conflict 表示同名容器已存在（多 server 实例 / 进程重启同时
        ensure 时的常见竞态），此时直接 get 一定能拿到刚刚被另一方创建的实例。
        其他错误（image not found、daemon error 等）直接上抛。
        """
        import docker.errors

        async with (nullcontext() if port_locked else user_port_lifecycle_lock(self._port_lock_root, self._user_id)):
            if self._port_bindings_resolver is not None:
                # The provider may outlive a released block. Reserve and publish
                # under the same cross-worker user lock, for every sandbox type.
                bindings = await run_async_cancellation_safe(
                    sandbox_support_to_thread(self._port_bindings_resolver)
                )
                self._port_bindings = normalize_port_bindings(bindings)
            client = self._get_client()
            try:
                return (
                    await run_async_cancellation_safe(self._create_container(
                        sandbox_type,
                        port_bindings=self._port_bindings,
                    )),
                    True,
                )
            except SandboxCreateError as exc:
                cause = exc.__cause__
                if isinstance(cause, docker.errors.APIError) and "Conflict" in str(cause):
                    container = await _to_thread(client.containers.get, name)
                    if not self._is_persistent:
                        await _to_thread(self._validate_temporary_container, container, sandbox_type)
                    return container, False
                raise

    async def _install_sandbox_cli_assets(
        self, container: docker.models.containers.Container
    ) -> None:
        from ..skills import legacy_mcp_adapter

        langchain2cli = self._resolve_builtin_cli_asset("langchain2cli.py")
        blade_source = self._resolve_blade_cli_binary()
        if blade_source is None:
            raise SandboxCreateError(
                "blade CLI 二进制不存在：请先执行 "
                "make -C builtin/clis/blade-cli build-all 构建 dist/blade"
            )

        legacy_mcp_source = Path(legacy_mcp_adapter.__file__)

        assets = (
            SandboxAsset("bin/blade", blade_source, 0o755),
            SandboxAsset("bin/langchain2cli", langchain2cli, 0o555),
            SandboxAsset("lib/blade/legacy_skill_mcp.py", legacy_mcp_source, 0o555),
        )
        try:
            await put_assets_if_changed(
                container,
                _to_thread,
                assets=assets,
                dest="/usr/local",
                read_operation="read_sandbox_cli_digest",
                put_operation="install_sandbox_cli_assets",
                label="沙盒内置 CLI",
            )
        except Exception as exc:
            raise SandboxCreateError(f"安装沙盒内置 CLI 失败: {exc}") from exc

    def _resolve_builtin_cli_asset(self, filename: str) -> Path:
        for parent in Path(__file__).resolve().parents:
            candidate = parent / "builtin" / "clis" / "langchain2cli" / filename
            if candidate.is_file():
                return candidate
        raise SandboxCreateError(
            f"内置 CLI 资产不存在: builtin/clis/langchain2cli/{filename}"
        )

    def _resolve_blade_cli_binary(self) -> Path | None:
        default_path = resolve_blade_cli_binary()
        return (
            default_path
            if default_path is not None and default_path.is_file()
            else None
        )

    def _build_container_name(self, sandbox_type: str) -> str:
        return build_provider_container_name(
            is_persistent=self._is_persistent,
            user_id=self._user_id,
            session_id=self._session_id,
            sandbox_type=sandbox_type,
        )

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

    async def _read_docker_info(self, client: Any) -> Mapping[str, Any] | None:
        """读一次 Docker info 供各资源限制共用；读不到返回 None。

        info 是一次阻塞 HTTP 调用，放线程里跑，且每次创建容器只读一次——沙盒创建本来就
        发生在事件循环上，多一次同步调用就多卡整个后端一次。
        """
        cached = self._docker_info_cache
        if cached is not None and time.monotonic() - cached[0] < 60:
            return cached[1]
        try:
            value = await _to_thread(client.info)
            self._docker_info_cache = (time.monotonic(), value)
            return value
        except Exception:
            logger.warning("无法读取 Docker info，跳过按宿主能力设置的资源限制")
            return None

    def _cpu_nano_limit(self, info: Mapping[str, Any] | None) -> int | None:
        """单个沙盒的 CPU 硬上限，换算成 Docker 的 NanoCpus（等同 `docker run --cpus`）。

        读不到宿主核数就返回 None（不设上限）：限不住 CPU 只是防护变弱，而拒绝创建沙盒
        会让整个会话不可用。
        """
        ratio = self._config.cpu_limit_ratio
        max_cores = self._config.cpu_limit_max_cores
        if info is None or ratio <= 0 or max_cores <= 0:
            return None
        host_cores = int(info.get("NCPU") or 0)
        if host_cores <= 0:
            return None
        # 单核宿主上 ratio 会算出小于 1 核，沙盒里的构建会慢到不可用，兜底给满 1 核。
        cores = max(min(host_cores * ratio, max_cores), 1.0)
        return int(cores * 1_000_000_000)

    def _storage_quota_supported(self, info: Mapping[str, Any] | None) -> bool:
        if info is None:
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
        return collect_provider_env(self._config)

    def _resolve_container_user(self) -> str | None:
        return resolve_container_user()

    async def _is_healthy(
        self,
        container: docker.models.containers.Container,
    ) -> bool:
        """检查容器是否仍然健康（running）。

        区分确定性失败（容器已删除）和瞬态错误（daemon 抖动）：
        - NotFound → 容器确已消失，返回 False
        - 其他异常 → 瞬态错误，保守返回 True 避免误重建
        """
        import docker.errors

        key = str(getattr(container, "id", None) or getattr(container, "short_id", ""))
        cached = self._health_cache.get(key)
        if cached is not None and time.monotonic() - cached[0] < 2:
            return cached[1]

        try:
            await asyncio.wait_for(_to_thread(container.reload), timeout=10)
            result = container.status == "running"
            self._health_cache[key] = (time.monotonic(), result)
            return result
        except docker.errors.NotFound:
            self._health_cache[key] = (time.monotonic(), False)
            return False
        except asyncio.TimeoutError:
            logger.warning(
                "reload 容器 %s 超时 (10s)，保守保持旧容器",
                container.short_id,
            )
            self._health_cache[key] = (time.monotonic(), True)
            return True
        except Exception:
            logger.debug(
                "reload 容器 %s 瞬态失败，保守保持旧容器",
                container.short_id,
            )
            self._health_cache[key] = (time.monotonic(), True)
            return True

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
        on_reap: Any = None,
        port_lock_root: Path | None = None,
        release_port_block: Callable[[str], int] | None = None,
        configured_image: str | None = None,
        history_paths_for_user: Any = None,
    ) -> None:
        await _reap_orphans(
            timeout_sec=timeout_sec,
            grace_period_sec=grace_period_sec,
            read_last_active_func=read_last_active,
            on_reap=on_reap,
            port_lock_root=port_lock_root,
            release_port_block=release_port_block,
            configured_image=configured_image,
            history_paths_for_user=history_paths_for_user,
        )

    @staticmethod
    async def cleanup_legacy_containers(*, port_lock_root: Path | None = None, history_paths_for_user: Any = None) -> int:
        return await cleanup_legacy_containers(port_lock_root=port_lock_root, history_paths_for_user=history_paths_for_user)

    @staticmethod
    async def list_alive_session_ids() -> set[str]:
        """Return session ids that still have a blade sandbox container."""
        # 周期性扫描：用进程级共享客户端，避免每轮都在事件循环上做一次
        # docker.from_env() 的版本协商往返（实测中位 12.9 ms）。客户端归进程
        # 所有，这里不再 close。
        try:
            client = await _to_thread(get_process_docker_client)
        except Exception as exc:
            logger.warning("sandbox session 扫描失败: %s", exc)
            return set()
        try:
            containers = await _to_thread(
                client.containers.list,
                filters={"label": LABEL_SESSION},
                all=True,
            )
            return {
                str(container.labels.get(LABEL_SESSION))
                for container in containers
                if container.labels.get(LABEL_SESSION)
            }
        except Exception as exc:
            logger.warning("sandbox session 扫描失败: %s", exc)
            return set()
