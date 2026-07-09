"""Docker deployment container manager for published V2 apps."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import socket
import time
import uuid
from collections.abc import AsyncIterator, Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from blade_agent.host.network_env import NetworkEnv
from blade_agent.host.sandbox._docker_persistent import (
    LABEL_USER_ID,
    _sanitize_container_name_part,
)
from blade_agent.host.sandbox.container_spec import (
    SandboxContainerSpecConfig,
    build_sandbox_container_spec,
)
from blade_agent.host.container_paths import container_workspace_path
from blade_agent.host.sandbox.docker import LABEL_SESSION, SandboxConfig
from blade_agent.host.sandbox.docker_runtime import resolve_host_bind_path

logger = logging.getLogger(__name__)

DEPLOY_PORT_START = 25001
DEPLOY_PORT_END = 27000

LABEL_DEPLOY = "blade.deploy"
LABEL_APP_NAME = "blade.app.name"
LABEL_APP_PORT = "blade.app.port"
LABEL_APP_HOST_PORT = "blade.app.host_port"
LABEL_APP_ICON = "blade.app.icon"
LABEL_APP_OPEN_IN = "blade.app.open_in"
LABEL_APP_CREATED_AT = "blade.app.created_at"
LABEL_APP_OS_APP_ID = "blade.app.os_app_id"
LABEL_APP_USERNAME = "blade.app.username"

APP_LABELS = {
    "deploy": LABEL_DEPLOY,
    "session_id": LABEL_SESSION,
    "user_id": LABEL_USER_ID,
    "name": LABEL_APP_NAME,
    "port": LABEL_APP_PORT,
    "host_port": LABEL_APP_HOST_PORT,
    "icon": LABEL_APP_ICON,
    "open_in": LABEL_APP_OPEN_IN,
    "created_at": LABEL_APP_CREATED_AT,
    "os_app_id": LABEL_APP_OS_APP_ID,
    "username": LABEL_APP_USERNAME,
}

DeployStatus = Literal["running", "restarting", "exited"]


class DeployError(RuntimeError):
    """Deployment container orchestration failed."""


@dataclass(frozen=True, slots=True)
class DeployAppSpec:
    name: str
    start: str
    port: int
    icon: str = ""
    open_in: str = "newTab"
    volumes: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class DeployLogs:
    session_id: str
    name: str
    status: DeployStatus
    tail: int
    lines: list[str] = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class DeployRecord:
    session_id: str
    user_id: str
    name: str
    app_port: int
    host_port: int
    icon: str
    open_in: str
    created_at: float
    os_app_id: str
    status: DeployStatus
    container_id: str
    container_name: str
    is_redeploy: bool = False
    # blade-os 侧应用归属的用户名。reconcile 补登记桌面图标时必须带上它,否则
    # blade-os 收到无 username 的 service-token 安装请求 → 落成 owner 为空的全局
    # app,泄漏到所有用户桌面(见 reconcile)。旧容器无此 label 时为空串。
    username: str = ""


def _container_labels(container: Any) -> dict[str, str]:
    attrs = getattr(container, "attrs", None) or {}
    labels = getattr(container, "labels", None) or attrs.get("Config", {}).get("Labels") or {}
    return {str(key): str(value) for key, value in labels.items()}


def _to_int(value: str | None, default: int = 0) -> int:
    try:
        return int(value or "")
    except ValueError:
        return default


def _to_float(value: str | None, default: float = 0.0) -> float:
    try:
        return float(value or "")
    except ValueError:
        return default


def _status(container: Any) -> DeployStatus:
    status = str(getattr(container, "status", "") or "").lower()
    if status in {"running", "restarting"}:
        return status  # type: ignore[return-value]
    return "exited"


def _is_port_available(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("0.0.0.0", port))
        except OSError:
            return False
    return True


def _is_port_binding_error(exc: BaseException) -> bool:
    if isinstance(exc, DeployError):
        return False
    text = str(exc).lower()
    return any(fragment in text for fragment in ("port is already allocated", "bind", "address already in use"))


class DeployManager:
    """Create, replace, list, and remove published app containers."""

    def __init__(
        self,
        *,
        image: str = "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:latest",
        config: SandboxConfig | None = None,
        client: Any | None = None,
        port_available: Callable[[int], bool] = _is_port_available,
        port_range: tuple[int, int] = (DEPLOY_PORT_START, DEPLOY_PORT_END),
        mem_limit: str = "1536m",
        cpu_shares: int = 1024,
        pids_limit: int | None = None,
        startup_probe_delay_sec: float = 1.5,
        port_ready_timeout_sec: float = 30.0,
        port_ready_interval_sec: float = 1.0,
        log_collect_delay_sec: float = 5.0,
        network_env_getter: Callable[[], NetworkEnv] | None = None,
    ) -> None:
        self._image = image
        self._config = config or SandboxConfig(image=image)
        self._client = client
        self._port_available = port_available
        self._port_start, self._port_end = port_range
        self._mem_limit = mem_limit
        self._cpu_shares = cpu_shares
        self._pids_limit = pids_limit if pids_limit is not None else self._config.pids_limit
        self._startup_probe_delay_sec = startup_probe_delay_sec
        self._port_ready_timeout_sec = port_ready_timeout_sec
        self._port_ready_interval_sec = port_ready_interval_sec
        self._log_collect_delay_sec = log_collect_delay_sec
        self._network_env_getter = network_env_getter
        self._lock = asyncio.Lock()

    def _get_client(self) -> Any:
        if self._client is None:
            try:
                import docker
                import docker.errors
            except ImportError as exc:
                raise DeployError("需要 docker 包才能发布应用。") from exc
            try:
                self._client = docker.from_env()
            except docker.errors.DockerException as exc:
                raise DeployError(f"无法连接 Docker daemon: {exc}") from exc
        return self._client

    async def deploy(
        self,
        *,
        session_id: str,
        user_id: str,
        manifest: DeployAppSpec,
        release_dir: Path,
        os_app_id: str = "",
        username: str = "",
    ) -> DeployRecord:
        async with self._lock:
            client = self._get_client()
            old_containers = await self._list_containers(
                session_id=session_id, app_name=manifest.name,
            )
            is_redeploy = len(old_containers) > 0
            old_port = self._existing_host_port(old_containers)

            if old_port is not None:
                stopped = await self._stop_containers(old_containers)
                try:
                    container = await self._create_container(
                        client=client,
                        session_id=session_id,
                        user_id=user_id,
                        manifest=manifest,
                        release_dir=release_dir,
                        host_port=old_port,
                        os_app_id=os_app_id,
                        username=username,
                    )
                except Exception:
                    await self._start_containers(stopped, ignore_errors=True)
                    raise
                await self._remove_containers(
                    old_containers,
                    skip_id=getattr(container, "id", ""),
                    ignore_errors=True,
                )
                return self._record_from_container(container, is_redeploy=is_redeploy)

            tried: set[int] = set()
            last_error: BaseException | None = None
            async for host_port in self._candidate_ports(old_port=None, exclude=tried):
                tried.add(host_port)
                try:
                    container = await self._create_container(
                        client=client,
                        session_id=session_id,
                        user_id=user_id,
                        manifest=manifest,
                        release_dir=release_dir,
                        host_port=host_port,
                        os_app_id=os_app_id,
                        username=username,
                    )
                    return self._record_from_container(container, is_redeploy=False)
                except Exception as exc:
                    last_error = exc
                    if _is_port_binding_error(exc):
                        continue
                    raise
            raise DeployError(f"没有可用发布端口: {last_error}") from last_error

    async def undeploy(self, session_id: str, *, app_name: str | None = None) -> None:
        async with self._lock:
            containers = await self._list_containers(session_id=session_id, app_name=app_name)
            await self._remove_containers(containers)

    async def list_deploys(self, user_id: str | None = None) -> list[DeployRecord]:
        containers = await self._list_containers(user_id=user_id)
        return [
            self._record_from_container(container)
            for container in self._latest_containers_by_identity(containers).values()
        ]

    async def get_deploy(self, session_id: str, *, app_name: str | None = None) -> DeployRecord | None:
        containers = await self._list_containers(session_id=session_id, app_name=app_name)
        if not containers:
            return None
        return self._record_from_container(max(containers, key=self._container_created_at))

    async def get_logs(self, session_id: str, *, app_name: str | None = None, tail: int = 100) -> DeployLogs | None:
        containers = await self._list_containers(session_id=session_id, app_name=app_name)
        if not containers:
            return None
        container = max(containers, key=self._container_created_at)
        labels = _container_labels(container)
        raw = await asyncio.to_thread(container.logs, tail=tail, timestamps=False)
        text = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw)
        lines = text.splitlines()
        return DeployLogs(
            session_id=labels.get(LABEL_SESSION, ""),
            name=labels.get(LABEL_APP_NAME, ""),
            status=_status(container),
            tail=tail,
            lines=lines,
        )

    async def read_os_app_id(self, session_id: str) -> str | None:
        record = await self.get_deploy(session_id)
        return record.os_app_id if record is not None else None

    async def list_all_os_app_ids(self) -> set[str]:
        containers = await self._list_containers()
        return {
            labels[LABEL_APP_OS_APP_ID]
            for labels in (_container_labels(container) for container in containers)
            if labels.get(LABEL_APP_OS_APP_ID)
        }

    async def _list_containers(
        self,
        *,
        session_id: str | None = None,
        user_id: str | None = None,
        app_name: str | None = None,
    ) -> list[Any]:
        label_filters = [f"{LABEL_DEPLOY}=true"]
        if session_id is not None:
            label_filters.append(f"{LABEL_SESSION}={session_id}")
        if user_id is not None:
            label_filters.append(f"{LABEL_USER_ID}={user_id}")
        if app_name is not None:
            label_filters.append(f"{LABEL_APP_NAME}={app_name}")
        client = self._get_client()
        return await asyncio.to_thread(
            client.containers.list,
            all=True,
            filters={"label": label_filters},
        )

    def _existing_host_port(self, containers: Iterable[Any]) -> int | None:
        ordered = sorted(containers, key=self._container_created_at, reverse=True)
        for container in ordered:
            port = _to_int(_container_labels(container).get(LABEL_APP_HOST_PORT))
            if port:
                return port
        return None

    async def _used_ports(self) -> set[int]:
        ports: set[int] = set()
        containers = await self._list_containers()
        for container in containers:
            port = _to_int(_container_labels(container).get(LABEL_APP_HOST_PORT))
            session = _container_labels(container).get(LABEL_SESSION)
            if port and session:
                ports.add(port)
        return ports

    async def _candidate_ports(self, *, old_port: int | None, exclude: set[int]) -> AsyncIterator[int]:
        used_ports = await self._used_ports()
        if old_port is not None:
            used_ports.discard(old_port)
            if old_port not in exclude and await asyncio.to_thread(self._port_available, old_port):
                yield old_port
        for port in range(self._port_start, self._port_end + 1):
            if port in exclude or port in used_ports:
                continue
            if await asyncio.to_thread(self._port_available, port):
                yield port

    def _container_created_at(self, container: Any) -> float:
        return _to_float(_container_labels(container).get(LABEL_APP_CREATED_AT))

    def _latest_containers_by_identity(self, containers: Iterable[Any]) -> dict[tuple[str, str], Any]:
        latest: dict[tuple[str, str], Any] = {}
        for container in containers:
            labels = _container_labels(container)
            session_id = labels.get(LABEL_SESSION, "")
            app_name = labels.get(LABEL_APP_NAME, "")
            if not session_id:
                continue
            key = (session_id, app_name)
            current = latest.get(key)
            if current is None or self._container_created_at(container) > self._container_created_at(current):
                latest[key] = container
        return latest

    async def _create_container(
        self,
        *,
        client: Any,
        session_id: str,
        user_id: str,
        manifest: DeployAppSpec,
        release_dir: Path,
        host_port: int,
        os_app_id: str,
        username: str = "",
    ) -> Any:
        try:
            release_dir = resolve_host_bind_path(release_dir, client, "release_dir")
        except ValueError as exc:
            raise DeployError(str(exc)) from exc

        spec = build_sandbox_container_spec(
            SandboxContainerSpecConfig(
                pip_index_url=self._config.pip_index_url,
                npm_config_registry=self._config.npm_config_registry,
                env_passthrough_prefixes=self._config.env_passthrough_prefixes,
            ),
            workspace_path=container_workspace_path(session_id),
            network_env=self._network_env_getter() if self._network_env_getter else None,
        )
        labels = {
            LABEL_DEPLOY: "true",
            LABEL_SESSION: session_id,
            LABEL_USER_ID: user_id,
            LABEL_APP_NAME: manifest.name,
            LABEL_APP_PORT: str(manifest.port),
            LABEL_APP_HOST_PORT: str(host_port),
            LABEL_APP_ICON: manifest.icon,
            LABEL_APP_OPEN_IN: manifest.open_in,
            LABEL_APP_CREATED_AT: str(time.time()),
            LABEL_APP_OS_APP_ID: os_app_id,
            LABEL_APP_USERNAME: username,
        }
        mount_volumes: dict[str, dict[str, str]] = {
            str(release_dir): {"bind": spec.working_dir, "mode": "rw"},
        }
        for vol_path in manifest.volumes:
            normalized = vol_path.removeprefix("./")
            vol_name = self._volume_name(session_id, normalized, manifest.name)
            container_path = f"{spec.working_dir}/{normalized}"
            mount_volumes[vol_name] = {"bind": container_path, "mode": "rw"}
        run_kwargs: dict[str, Any] = {
            "image": self._image,
            "detach": True,
            "name": self._container_name(session_id),
            "user": spec.user,
            "volumes": mount_volumes,
            "working_dir": spec.working_dir,
            "environment": spec.environment,
            "labels": labels,
            "command": ["sh", "-lc", manifest.start],
            "network_mode": "bridge",
            "extra_hosts": spec.extra_hosts,
            "ports": {f"{manifest.port}/tcp": host_port},
            # 创建时不设置重启策略：应用启动即崩时容器直接退出，
            # 便于收集报错日志返回给智能体；健康检查通过后再补上 unless-stopped
            "mem_limit": self._mem_limit,
            "cpu_shares": self._cpu_shares,
            "pids_limit": self._pids_limit,
        }

        container = await asyncio.to_thread(client.containers.run, **run_kwargs)
        try:
            await asyncio.wait_for(asyncio.to_thread(container.reload), timeout=10)
            if getattr(container, "status", "") != "running":
                logs = await self._collect_container_logs(container)
                await asyncio.to_thread(container.remove, force=True)
                raise DeployError(f"部署容器启动后未进入运行状态\n\n容器日志:\n{logs}")
            if self._startup_probe_delay_sec > 0:
                await asyncio.sleep(self._startup_probe_delay_sec)
            await asyncio.wait_for(asyncio.to_thread(container.reload), timeout=10)
            if getattr(container, "status", "") != "running":
                logs = await self._collect_container_logs(container)
                await asyncio.to_thread(container.remove, force=True)
                raise DeployError(f"部署容器启动命令已退出\n\n容器日志:\n{logs}")
            if not await self._wait_for_container_port(container, manifest.port):
                logs = await self._collect_container_logs(container)
                exited = getattr(container, "status", "") != "running"
                await asyncio.to_thread(container.remove, force=True)
                if exited:
                    raise DeployError(f"部署容器启动命令已退出\n\n容器日志:\n{logs}")
                raise DeployError(
                    f"应用未在声明端口 {manifest.port} 就绪，请检查 blade-app.yaml 的 port 与启动命令是否匹配\n\n容器日志:\n{logs}"
                )
            try:
                await asyncio.to_thread(container.update, restart_policy={"Name": "unless-stopped"})
            except Exception:
                logger.warning(
                    "failed to set restart policy on deploy container: container=%s",
                    getattr(container, "name", "") or getattr(container, "id", ""),
                    exc_info=True,
                )
            # 应用可能在端口就绪后、重启策略生效前的窗口内崩溃——此时容器
            # 不会被 Docker 自动拉起。最后复查一次，避免把死容器当发布成功
            await asyncio.wait_for(asyncio.to_thread(container.reload), timeout=10)
            if getattr(container, "status", "") != "running":
                logs = await self._collect_container_logs(container)
                await asyncio.to_thread(container.remove, force=True)
                raise DeployError(f"部署容器启动命令已退出\n\n容器日志:\n{logs}")
        except Exception:
            try:
                await asyncio.to_thread(container.remove, force=True)
            except Exception:
                pass
            raise
        return container

    async def _collect_container_logs(self, container: Any, tail: int = 200) -> str:
        if self._log_collect_delay_sec > 0:
            await asyncio.sleep(self._log_collect_delay_sec)
        try:
            logs: bytes = await asyncio.to_thread(container.logs, tail=tail)
            return logs.decode("utf-8", errors="replace").strip() or "(empty)"
        except Exception as exc:
            return f"(failed to collect logs: {exc})"

    async def _wait_for_container_port(self, container: Any, port: int) -> bool:
        deadline = time.monotonic() + self._port_ready_timeout_sec
        while True:
            await asyncio.wait_for(asyncio.to_thread(container.reload), timeout=10)
            if getattr(container, "status", "") != "running":
                return False
            if await asyncio.to_thread(self._probe_container_port, container, port):
                return True
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(self._port_ready_interval_sec)

    def _probe_container_port(self, container: Any, port: int) -> bool:
        command = [
            "python3",
            "-c",
            (
                "import ipaddress,socket,subprocess,sys\n"
                "ips=subprocess.check_output(['hostname','-i'],text=True).split()\n"
                "ip=None\n"
                "for value in ips:\n"
                "    try:\n"
                "        parsed=ipaddress.ip_address(value)\n"
                "    except ValueError:\n"
                "        continue\n"
                "    if parsed.version == 4 and not parsed.is_loopback:\n"
                "        ip=value\n"
                "        break\n"
                "if ip is None:\n"
                "    sys.exit(2)\n"
                "s=socket.socket();s.settimeout(1);"
                f"s.connect((ip,{int(port)}));"
                "s.close()\n"
            ),
        ]
        try:
            exit_code, _output = container.exec_run(command)
        except Exception:
            # 容器在探测瞬间退出/重启会导致 exec 报 409，视为探测失败，
            # 由 _wait_for_container_port 的状态检查决定是否终止等待
            return False
        return int(exit_code) == 0

    async def _remove_containers(
        self,
        containers: Iterable[Any],
        *,
        skip_id: str = "",
        ignore_errors: bool = False,
    ) -> None:
        for container in containers:
            if skip_id and getattr(container, "id", "") == skip_id:
                continue
            try:
                await asyncio.to_thread(container.remove, force=True)
            except Exception as exc:
                if not ignore_errors:
                    raise
                try:
                    await asyncio.to_thread(container.stop)
                    continue
                except Exception as stop_exc:
                    logger.warning(
                        "failed to remove and stop old deploy container after replacement: "
                        "container=%s remove_error=%s stop_error=%s",
                        getattr(container, "name", "") or getattr(container, "id", ""),
                        exc,
                        stop_exc,
                    )
                    continue

    async def _stop_containers(self, containers: Iterable[Any]) -> list[Any]:
        stopped: list[Any] = []
        for container in containers:
            if _status(container) == "exited":
                continue
            try:
                await asyncio.to_thread(container.stop)
                stopped.append(container)
            except Exception:
                await self._start_containers(stopped, ignore_errors=True)
                raise
        return stopped

    async def _start_containers(self, containers: Iterable[Any], *, ignore_errors: bool = False) -> None:
        for container in containers:
            try:
                await asyncio.to_thread(container.start)
            except Exception:
                if not ignore_errors:
                    raise
                logger.warning(
                    "failed to restart old deploy container: container=%s",
                    getattr(container, "name", "") or getattr(container, "id", ""),
                    exc_info=True,
                )

    def _record_from_container(self, container: Any, *, is_redeploy: bool = False) -> DeployRecord:
        labels = _container_labels(container)
        return DeployRecord(
            session_id=labels.get(LABEL_SESSION, ""),
            user_id=labels.get(LABEL_USER_ID, ""),
            name=labels.get(LABEL_APP_NAME, ""),
            app_port=_to_int(labels.get(LABEL_APP_PORT)),
            host_port=_to_int(labels.get(LABEL_APP_HOST_PORT)),
            icon=labels.get(LABEL_APP_ICON, ""),
            open_in=labels.get(LABEL_APP_OPEN_IN, ""),
            created_at=_to_float(labels.get(LABEL_APP_CREATED_AT)),
            os_app_id=labels.get(LABEL_APP_OS_APP_ID, ""),
            status=_status(container),
            container_id=str(getattr(container, "id", "") or ""),
            container_name=str(getattr(container, "name", "") or ""),
            is_redeploy=is_redeploy,
            username=labels.get(LABEL_APP_USERNAME, ""),
        )

    def _container_name(self, session_id: str) -> str:
        session_part = _sanitize_container_name_part(session_id, "session")
        return f"blade-deploy-{session_part}-{uuid.uuid4().hex[:6]}"[:253]

    @staticmethod
    def _volume_name(session_id: str, normalized_path: str, app_name: str = "") -> str:
        key = f"{normalized_path}:{app_name}" if app_name else normalized_path
        path_hash = hashlib.sha1(key.encode()).hexdigest()[:8]
        session_part = _sanitize_container_name_part(session_id, "session")
        return f"blade-vol-{session_part}-{path_hash}"[:253]
