"""Docker 容器沙盒，实现 SandboxProvider + StreamingProvider + DepsInstallProvider。"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import logging
import os
import platform
import shutil
import subprocess
import tarfile
import tempfile
import time
import uuid
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Mapping

from blade_agent.core.protocols.execution import LsEntry

from ._docker_persistent import (
    LABEL_PERSISTENT,
    LABEL_USER_ID,
    ResetResult,
    UpgradeResult,
    _build_persistent_container_name,
    _persistent_container_locks,
    _persistent_deps_installed,
    _persistent_lock_key,
    _sanitize_container_name_part,
    read_persistent_container_version,
    resolve_newest_local_sandbox_image,
    reset_user_computer,
    upgrade_user_computer,
)
from ._docker_agent_home import install_agent_home
from ._daemon_client import SandboxDaemonClient, SandboxDaemonError
from ._docker_deps import DockerDepsMixin
from ._docker_mount_validation import (
    CONTAINER_HOME,
    SKILLS_MOUNT_PATH,
    is_mount_start_error,
    persistent_container_mount_mismatch,
)
from ._docker_reaper import reap_orphans as _reap_orphans
from ._docker_stats import (
    docker_operation_source,
    get_docker_client_stats,
    instrument_docker_client,
    record_docker_client_call,
)
from .docker_bg import DockerBackgroundMixin, read_last_active
from .docker_container_create import DockerContainerCreateMixin
from .docker_exec import DockerExecMixin
from .docker_utils import (
    PROXY_ENV_KEYS,
    apply_package_registry_env,
    rewrite_loopback_proxy,
    shell_quote,
)
from .container_spec import CONTAINER_AGENT_HOME
from ..container_paths import container_workspace_path
from .docker_runtime import (
    collect_container_env,
    current_container_id,
    load_current_container_mounts,
    resolve_container_user,
    resolve_mount_source,
    safe_resolve_dir,
)
from .local import DEFAULT_MAX_PIPE_CAPTURE_BYTES

if TYPE_CHECKING:
    import docker.models.containers

    from blade_agent.core.events import EventHandler
logger = logging.getLogger(__name__)
_to_thread = asyncio.to_thread

__all__ = [
    "DockerSandboxProvider",
    "CONTAINER_HOME",
    "LABEL_PERSISTENT",
    "LABEL_USER_ID",
    "SKILLS_MOUNT_PATH",
    "current_container_id",
    "get_docker_client_stats",
    "load_current_container_mounts",
    "resolve_mount_source",
    "safe_resolve_dir",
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

# 沙盒环境描述烘焙在不被遮蔽的 /opt/blade（见 Dockerfile）。
# 不能放 /root/.blade —— 持久化 user-home 卷会整体遮蔽 /root，文档读不到。
BAKED_AGENTS_MD_PATH = "/opt/blade/sandbox-meta/AGENTS.md"
LABEL_SESSION = "blade.session_id"
LABEL_TYPE = "blade.sandbox_type"
LABEL_LAST_ACTIVE = "blade.last_active"
DAEMON_MOUNT_PATH = "/var/blade/daemon"
DAEMON_SOCKET_FILENAME = "blade-daemon.sock"
DAEMON_LOG_FILENAME = "blade-daemon.log"
DAEMON_HOST_TMP_DIRNAME = "blade-agent-daemon"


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


def _default_blade_cli_binary_path(*, build_if_missing: bool = False) -> Path | None:
    for parent in Path(__file__).resolve().parents:
        cli_dir = parent / "cli"
        dist_dir = cli_dir / "dist"
        candidate = dist_dir / "blade"
        if candidate.is_file() and _is_linux_elf_for_current_arch(candidate):
            if build_if_missing and _blade_cli_binary_is_stale(candidate, cli_dir):
                return _build_default_blade_cli_binary(cli_dir, candidate)
            return candidate
        if build_if_missing and (cli_dir / "go.mod").is_file():
            return _build_default_blade_cli_binary(cli_dir, candidate)
    return None


def _daemon_run_root_for_session(session_id: str) -> Path:
    session_hash = hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:12]
    uid = getattr(os, "getuid", lambda: 0)()
    return Path(tempfile.gettempdir()) / DAEMON_HOST_TMP_DIRNAME / str(uid) / session_hash


def _blade_cli_binary_is_stale(binary_path: Path, cli_dir: Path) -> bool:
    try:
        binary_mtime = binary_path.stat().st_mtime
    except OSError:
        return True

    source_paths = list(cli_dir.rglob("*.go"))
    source_paths.extend(cli_dir.rglob("*.md"))
    for metadata_name in ("go.mod", "go.sum"):
        metadata_path = cli_dir / metadata_name
        if metadata_path.is_file():
            source_paths.append(metadata_path)

    for source_path in source_paths:
        try:
            if source_path.stat().st_mtime > binary_mtime:
                return True
        except OSError:
            continue
    return False


def _build_default_blade_cli_binary(cli_dir: Path, output_path: Path) -> Path | None:
    arch = platform.machine().lower()
    goarch = "arm64" if arch in {"aarch64", "arm64"} else "amd64"
    go_binary = _resolve_go_binary()
    if go_binary is None:
        logger.warning("构建 Blade CLI 失败，跳过注入: cli_dir=%s error=go not found", cli_dir)
        return None
    try:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [str(go_binary), "build", "-trimpath", "-ldflags", "-s -w", "-o", str(output_path), "."],
            cwd=cli_dir,
            env={**os.environ, "GOOS": "linux", "GOARCH": goarch, "CGO_ENABLED": "0"},
            check=True,
            capture_output=True,
            text=True,
        )
    except (OSError, subprocess.CalledProcessError) as exc:
        logger.warning("构建 Blade CLI 失败，跳过注入: cli_dir=%s error=%s", cli_dir, exc)
        return None
    if output_path.is_file() and _is_linux_elf_for_current_arch(output_path):
        return output_path
    logger.warning("构建 Blade CLI 后未得到当前架构 Linux 产物，跳过注入: %s", output_path)
    return None


def _resolve_go_binary() -> Path | None:
    """Find a usable Go binary even when services start with a narrow PATH."""
    env_value = os.environ.get("BLADE_GO_BINARY", "").strip()
    if env_value:
        candidate = Path(env_value).expanduser()
        if candidate.is_file():
            return candidate

    path_value = shutil.which("go")
    if path_value:
        return Path(path_value)

    home = Path.home()
    candidates = [
        home / ".local" / "go" / "bin" / "go",
        home / "go" / "bin" / "go",
        *sorted((home / ".local").glob("go*/bin/go"), reverse=True),
        Path("/usr/local/go/bin/go"),
        Path("/opt/homebrew/bin/go"),
        Path("/usr/bin/go"),
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def _is_linux_elf_for_current_arch(path: Path) -> bool:
    try:
        header = path.read_bytes()[:20]
    except OSError:
        return False
    if len(header) < 20 or header[:4] != b"\x7fELF":
        return False

    ei_data = header[5]
    if ei_data == 1:
        byteorder = "little"
    elif ei_data == 2:
        byteorder = "big"
    else:
        return False

    machine = int.from_bytes(header[18:20], byteorder)
    arch = platform.machine().lower()
    expected_machine = 183 if arch in {"aarch64", "arm64"} else 62
    return machine == expected_machine



@dataclass
class SandboxConfig:
    """Docker 沙盒配置。"""

    image: str = "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:latest"
    session_cleanup_timeout_sec: int = 1800
    orphan_grace_period_sec: int = 300
    pip_index_url: str = ""
    npm_config_registry: str = ""
    daemon_enabled: bool = False
    temp_mem_limit: str = "768m"
    temp_cpu_shares: int = 512
    temp_storage_size: str = "5G"
    persistent_mem_limit: str = "4g"
    persistent_cpu_shares: int = 1024
    persistent_storage_size: str = "8G"
    pids_limit: int = 512
    #: 每条 PIPE 原始捕获字节上限（与 SANDBOX_MAX_PIPE_CAPTURE_BYTES 对齐）。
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

class DockerSandboxProvider(
    DockerBackgroundMixin, DockerContainerCreateMixin, DockerDepsMixin, DockerExecMixin
):
    """Docker 容器沙盒 provider。"""

    CONTAINER_SESSION_DIR: str = ""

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
        if not is_persistent:
            temp_root = self._root / ".root"
            temp_root.mkdir(parents=True, exist_ok=True)
        self._user_home_host_path = user_home_host_path
        if is_persistent and user_home_host_path is not None:
            self._session_root = user_home_host_path
            self._bg_logs_root = (user_home_host_path / ".agent" / "bg_logs").resolve()
        else:
            self._session_root = self._root.parent
            self._bg_logs_root = (
                bg_logs_dir.resolve()
                if bg_logs_dir is not None
                else (self._root / ".agent" / "bg_tasks").resolve()
            )
        self._skills_root = skills_root.resolve() if skills_root is not None else None
        self._bg_logs_root.mkdir(parents=True, exist_ok=True)
        self._image = image
        self.event_handler = event_handler
        self._session_id = session_id or f"session-{uuid.uuid4().hex[:12]}"
        self.CONTAINER_SESSION_DIR = container_workspace_path(self._session_id)
        self._max_output_bytes = max_output_bytes
        self._config = config or SandboxConfig(image=image)
        self._user_id = user_id
        self._is_persistent = is_persistent
        self._port_bindings = _normalize_port_bindings(port_bindings)
        self._id = f"docker-{uuid.uuid4().hex[:12]}"

        # 容器池
        self._containers: dict[str, docker.models.containers.Container] = {}
        self._container_locks: dict[str, asyncio.Lock] = {}
        self._container_ids: dict[str, str] = {}  # sandbox_type → 当前容器 id
        self._deps_installed: set[tuple[str, str, str, str]] = set()  # (container_id, image_digest, sandbox_type, cache_key)
        self._image_digests: dict[str, str] = {}  # sandbox_type → image digest
        self._background_run_nonces: dict[str, str] = {}
        self._last_known_background_status: dict[str, dict[str, Any] | None] = {}
        self._bg_streams: dict[str, Any] = {}
        self._max_bg_output_lines: int = 500
        self._background_tasks: set[asyncio.Task[Any]] = set()
        self._docker_client: Any = None
        self._cached_agents_md: str | None = None
        self._agents_md_lock = asyncio.Lock()
        self._agents_md_missing = False
        self._daemon_ready_containers: set[str] = set()
        self._heartbeat_last_flushed_at: dict[str, float] = {}
        self._heartbeat_pending_flushes: dict[str, asyncio.Task[None]] = {}
        self._daemon_run_root = _daemon_run_root_for_session(self._session_id)
        self._daemon_run_root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._daemon_run_root.chmod(0o700)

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
                    "Blade Agent 需要 docker 包。请安装: pip install blade-agent-host[sandbox]"
                ) from exc

            try:
                self._docker_client = instrument_docker_client(docker.from_env())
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
        container = await self._ensure_container("default")
        data = await self.read_file_bytes(path, container=container)
        return data.decode("utf-8", errors="replace")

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
                content = await self._cat_container_file(BAKED_AGENTS_MD_PATH)
            except FileNotFoundError:
                # 镜像必定烘焙了这份文档；读不到说明沙盒镜像与后端版本不一致，
                # 明确报错而非静默注入空（否则智能体会丢失"已预装能力"上下文）。
                logger.error(
                    "沙盒环境描述缺失: %s 不存在，沙盒镜像可能与后端版本不一致",
                    BAKED_AGENTS_MD_PATH,
                )
                self._agents_md_missing = True
                return None
            except Exception:
                logger.warning("failed to read baked AGENTS.md from sandbox", exc_info=True)
                return None
            self._cached_agents_md = content
            return self._cached_agents_md

    async def _cat_container_file(self, path: str) -> str:
        daemon = await self._maybe_get_daemon_client()
        if daemon is not None:
            try:
                return (await daemon.read_file(path)).decode("utf-8", errors="replace")
            except Exception:
                logger.debug(
                    "sandbox daemon read failed for path=%s, fallback to docker exec",
                    path,
                    exc_info=True,
                )
        result = await self.execute_command(
            f"cat {shell_quote(path)}",
            cwd=self.CONTAINER_SESSION_DIR,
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
        if result.exit_code == 1:
            raise FileNotFoundError(path)
        raise OSError(f"cat exit_code={result.exit_code} for {path}")

    async def read_file_bytes(
        self,
        path: str,
        *,
        container: docker.models.containers.Container | None = None,
    ) -> bytes:
        container = container or await self._ensure_container("default")
        daemon = await self._maybe_get_daemon_client(container=container)
        if daemon is not None:
            try:
                return await daemon.read_file(path)
            except Exception:
                logger.debug(
                    "sandbox daemon read bytes failed for path=%s, fallback to get_archive",
                    path,
                    exc_info=True,
                )
        try:
            bits, _stat = await _to_thread(container.get_archive, path)
            data = b"".join(bits)
            with tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as tar:
                members = tar.getmembers()
                if not members or not members[0].isfile():
                    raise IsADirectoryError(path)
                file_obj = tar.extractfile(members[0])
                if file_obj is None:
                    raise FileNotFoundError(path)
                return file_obj.read()
        except FileNotFoundError:
            raise
        except IsADirectoryError:
            raise
        except Exception as exc:
            message = str(exc)
            if "404" in message or "Could not find the file" in message:
                raise FileNotFoundError(path) from exc
            raise OSError(f"failed to read sandbox file {path}: {exc}") from exc

    def cached_agents_md(self) -> str | None:
        return self._cached_agents_md

    async def write_file(self, path: str, content: str) -> None:
        container = await self._ensure_container("default")
        normalized_path = path.rstrip("/")
        if normalized_path in {"", self.CONTAINER_SESSION_DIR, "/root"}:
            raise IsADirectoryError(path)
        parent, _, filename = normalized_path.rpartition("/")
        if not filename:
            raise IsADirectoryError(path)
        if not parent:
            parent = self.CONTAINER_SESSION_DIR
        daemon = await self._maybe_get_daemon_client(container=container)
        if daemon is not None:
            try:
                await daemon.write_file(normalized_path, content.encode("utf-8"))
                record_docker_client_call("daemon.write_file.session.ok")
                return
            except Exception:
                record_docker_client_call("daemon.write_file.session.failed")
                logger.debug("sandbox daemon write failed, fallback to put_archive", exc_info=True)
        mkdir = await self.execute_command(
            f"mkdir -p {shell_quote(parent)}",
            cwd=self.CONTAINER_SESSION_DIR,
            timeout=10,
        )
        if mkdir.exit_code not in (0, None):
            raise OSError(mkdir.output.strip() or f"failed to create directory {parent}")
        buf = io.BytesIO()
        data = content.encode("utf-8")
        with tarfile.open(fileobj=buf, mode="w") as tar:
            info = tarfile.TarInfo(name=filename)
            info.size = len(data)
            info.mtime = int(time.time())
            tar.addfile(info, io.BytesIO(data))
        buf.seek(0)
        with docker_operation_source("containers.put_archive", "write_file_fallback"):
            await _to_thread(container.put_archive, parent, buf)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        daemon = await self._maybe_get_daemon_client()
        if daemon is not None:
            try:
                return await daemon.list_dir(path)
            except Exception:
                logger.debug("sandbox daemon list failed, fallback to docker exec", exc_info=True)
        command = (
            "python3 - <<'PY'\n"
            "import json, os, sys\n"
            f"path = {path!r}\n"
            "try:\n"
            "    names = sorted(os.listdir(path))\n"
            "except FileNotFoundError:\n"
            "    raise SystemExit(2)\n"
            "rows = []\n"
            "for name in names:\n"
            "    full = os.path.join(path, name)\n"
            "    try:\n"
            "        st = os.stat(full)\n"
            "    except OSError:\n"
            "        continue\n"
            "    rows.append({'name': name, 'is_dir': os.path.isdir(full), 'size': st.st_size})\n"
            "print(json.dumps(rows, ensure_ascii=False))\n"
            "PY"
        )
        result = await self.execute_command(command, cwd=self.CONTAINER_SESSION_DIR, timeout=10)
        if result.exit_code == 2:
            raise FileNotFoundError(path)
        if result.exit_code not in (0, None):
            raise OSError(result.output.strip() or f"failed to list {path}")
        rows = json.loads(result.output or "[]")
        return [
            LsEntry(
                name=str(row["name"]),
                is_dir=bool(row["is_dir"]),
                size=int(row["size"]),
            )
            for row in rows
        ]

    def _host_daemon_socket_path(self) -> Path:
        return self._daemon_run_root / DAEMON_SOCKET_FILENAME

    def _container_daemon_socket_path(self) -> str:
        return f"{DAEMON_MOUNT_PATH}/{DAEMON_SOCKET_FILENAME}"

    def _container_daemon_log_path(self) -> str:
        return f"{DAEMON_MOUNT_PATH}/{DAEMON_LOG_FILENAME}"

    async def _maybe_get_daemon_client(
        self,
        *,
        container: docker.models.containers.Container | None = None,
    ) -> SandboxDaemonClient | None:
        if not self._config.daemon_enabled:
            record_docker_client_call("daemon.client.disabled")
            return None
        try:
            client = await self._ensure_daemon(container=container)
            record_docker_client_call("daemon.client.ready")
            return client
        except Exception:
            record_docker_client_call("daemon.client.unavailable")
            logger.debug("sandbox daemon unavailable, use docker fallback", exc_info=True)
            return None

    async def _ensure_daemon(
        self,
        *,
        container: docker.models.containers.Container | None = None,
    ) -> SandboxDaemonClient:
        container = container or await self._ensure_container("default")
        container_id = container.id or container.short_id or ""
        client = SandboxDaemonClient(socket_path=self._host_daemon_socket_path())
        if container_id in self._daemon_ready_containers:
            try:
                await asyncio.wait_for(client.ping(), timeout=1.0)
                record_docker_client_call("daemon.ping.cached_ready")
                return client
            except Exception:
                record_docker_client_call("daemon.ping.cached_failed")
                self._daemon_ready_containers.discard(container_id)
        await self._ensure_daemon_started(container)
        for _ in range(20):
            try:
                await asyncio.wait_for(client.ping(), timeout=1.0)
                self._daemon_ready_containers.add(container_id)
                record_docker_client_call("daemon.ping.ready_after_start")
                return client
            except Exception:
                record_docker_client_call("daemon.ping.retry_failed")
                await asyncio.sleep(0.25)
        record_docker_client_call("daemon.ping.timeout")
        raise SandboxDaemonError("sandbox daemon did not become ready in time")

    async def _start_daemon_process(self, container: docker.models.containers.Container) -> None:
        record_docker_client_call("daemon.start.attempt")
        sock_path = self._container_daemon_socket_path()
        log_path = self._container_daemon_log_path()
        command = (
            f"mkdir -p {shell_quote(DAEMON_MOUNT_PATH)} && "
            f"rm -f {shell_quote(sock_path)} && "
            f"nohup /usr/local/bin/blade daemon "
            f"--sock {shell_quote(sock_path)} "
            f"--workspace {shell_quote(self.CONTAINER_SESSION_DIR)} "
            f"--home {shell_quote(CONTAINER_AGENT_HOME)} "
            f">{shell_quote(log_path)} 2>&1 </dev/null &"
        )
        result = await _to_thread(
            container.exec_run,
            cmd=["sh", "-lc", command],
        )
        exit_code = getattr(result, "exit_code", None)
        if exit_code not in (0, None):
            output = getattr(result, "output", b"")
            record_docker_client_call("daemon.start.exit_nonzero")
            raise SandboxDaemonError(
                f"start sandbox daemon failed: exit_code={exit_code} output={output!r}"
            )
        record_docker_client_call("daemon.start.ok")

    async def _ensure_daemon_started(self, container: docker.models.containers.Container) -> None:
        if not self._config.daemon_enabled:
            return
        if not hasattr(container, "exec_run"):
            record_docker_client_call("daemon.start.skipped_no_exec_run")
            logger.debug("container has no exec_run, skip starting sandbox daemon")
            return
        container_id = container.id or container.short_id or ""
        if container_id in self._daemon_ready_containers:
            record_docker_client_call("daemon.start.skipped_already_ready")
            return
        try:
            await self._start_daemon_process(container)
        except Exception:
            record_docker_client_call("daemon.start.failed")
            logger.debug("failed to start sandbox daemon; keep docker fallback", exc_info=True)

    async def start(self) -> None:
        """Provider 级准备。不预创建容器，保持懒创建语义。"""
        # 懒创建：容器仅在首次 _ensure_container 时创建

    async def stop(self) -> None:
        """停止并移除该 session 的所有容器。

        先逐个删除容器，删除成功后才从状态中移除。
        删除失败的容器保留在 _containers 中，由 reap_orphans 兜底。
        """
        try:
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
        finally:
            if self._docker_client is not None:
                try:
                    await _to_thread(self._docker_client.close)
                except Exception:
                    pass
                self._docker_client = None

    async def disconnect(self) -> None:
        """Close the Docker client without stopping or removing containers."""
        if self._docker_client is None:
            return
        try:
            await _to_thread(self._docker_client.close)
        finally:
            self._docker_client = None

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

            existing = await self._find_existing_session_container(sandbox_type)
            if existing is not None and await self._is_healthy(existing):
                logger.info(
                    "复用已存在容器: id=%s, session=%s, type=%s",
                    existing.short_id, self._session_id, sandbox_type,
                )
                self._containers[sandbox_type] = existing
                self._container_ids[sandbox_type] = existing.id or existing.short_id or ""
                return existing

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

    async def _find_existing_session_container(
        self,
        sandbox_type: str,
    ) -> docker.models.containers.Container | None:
        """Find a live container for this non-persistent session after backend restart.

        Non-persistent container names intentionally include a random suffix, so a
        restarted backend cannot look them up by name.  App development sessions
        reserve host ports for the whole session; if an old container is still
        alive, creating a new one would fail with "port is already allocated".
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
            containers = await _to_thread(client.containers.list, all=True, filters=filters)
        except Exception:
            logger.debug(
                "查找已有容器失败: session=%s, type=%s",
                self._session_id, sandbox_type,
                exc_info=True,
            )
            return None
        for candidate in containers:
            if getattr(candidate, "status", None) == "running":
                return candidate
        return None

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
                if persistent_container_mount_mismatch(self, container, sandbox_type, SandboxCreateError):
                    old_id = container.id or container.short_id or name
                    if container.status == "running":
                        raise SandboxCreateError(
                            "持久沙盒容器正在运行，但挂载属于其他会话或旧工作区，"
                            f"拒绝强制移除正在使用的容器: {old_id}"
                        )
                    logger.warning(
                        "持久沙盒容器 %s 的挂载已过期，移除后重建 (user=%s, type=%s)",
                        old_id, self._user_id, sandbox_type,
                    )
                    await self._remove_stale_persistent_container(container, sandbox_type, old_id)
                    container = await self._create_persistent_container_with_retry(sandbox_type, name)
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
                            old_id, self._user_id, sandbox_type, exc,
                        )
                        await self._remove_stale_persistent_container(container, sandbox_type, old_id)
                        container = await self._create_persistent_container_with_retry(sandbox_type, name)
            except docker.errors.NotFound:
                container = await self._create_persistent_container_with_retry(sandbox_type, name)

            await self._install_blade_cli_binary(container)
            # 复用已存在的持久容器时也要刷新全局 agent home，否则旧容器或
            # 内置 skill 更新后 ~/.agents/skills 会过期/缺失（幂等，安全重跑）。
            await install_agent_home(container)
            await self._ensure_daemon_started(container)
            container_id: str = container.id or container.short_id or ""
            self._containers[sandbox_type] = container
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

    def _clear_persistent_container_state(self, sandbox_type: str, container_id: str) -> None:
        self._containers.pop(sandbox_type, None)
        self._container_ids.pop(sandbox_type, None)
        self._image_digests.pop(sandbox_type, None)
        for key in list(_persistent_deps_installed):
            if key[0] == container_id:
                _persistent_deps_installed.remove(key)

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

    async def _install_blade_cli_binary(self, container: docker.models.containers.Container) -> None:
        source = self._resolve_blade_cli_binary()
        if source is None:
            return
        data = source.read_bytes()
        archive = io.BytesIO()
        info = tarfile.TarInfo("blade")
        info.size = len(data)
        info.mode = 0o755
        with tarfile.open(fileobj=archive, mode="w") as tar:
            tar.addfile(info, io.BytesIO(data))
        archive.seek(0)
        try:
            with docker_operation_source("containers.put_archive", "install_blade_cli"):
                await _to_thread(container.put_archive, "/usr/local/bin", archive.getvalue())
        except Exception as exc:
            raise SandboxCreateError(f"安装 Blade CLI 到沙盒失败: {exc}") from exc
        logger.info("已安装最新 Blade CLI 到沙盒: source=%s", source)

    def _resolve_blade_cli_binary(self) -> Path | None:
        default_path = _default_blade_cli_binary_path(build_if_missing=True)
        return default_path if default_path is not None and default_path.is_file() else None

    def _build_container_name(self, sandbox_type: str) -> str:
        if self._is_persistent:
            assert self._user_id is not None
            return _build_persistent_container_name(self._user_id, sandbox_type, self._session_id)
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
            client = instrument_docker_client(docker.from_env())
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
        finally:
            await _to_thread(client.close)
