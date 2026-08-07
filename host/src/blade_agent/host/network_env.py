"""Auto-detect network environment and surrounding services."""

from __future__ import annotations

import asyncio
import enum
import logging
import os
from dataclasses import dataclass
from typing import Callable

import httpx

logger = logging.getLogger(__name__)

PROBE_TIMEOUT = 3.0
PROBE_INTERVAL = 3600  # 1 hour


class NetworkEnv(enum.StrEnum):
    CHINA = "china"
    INTERNATIONAL = "international"
    OFFLINE = "offline"


@dataclass(frozen=True, slots=True)
class ServiceInfo:
    """A detected surrounding service."""

    name: str
    url: str
    online: bool
    description: str


_SERVICE_DEFS: list[tuple[str, str, str, str]] = [
    # (name, env_var, health_path, description)
    ("Blade OS", "BLADE_OS_BASE_URL", "/api/health", "桌面系统，应用上线走 deploy 技能（生成 Dockerfile/docker-compose 后提交 Blade OS 托管）"),
    ("Blade Hub", "BLADE_HUB_URL,SKILL_REGISTRY_URL", "/api/skills/search?text=test&size=1", "技能注册中心，可搜索和下载远程技能"),
    ("Mock Center", "MOCK_CENTER_URL", "/health", "演示数据中心，包含各类业务场景的示例数据，可用于引导用户体验系统功能。直接访问该服务的根路由即可获取数据使用指南"),
]


async def probe_services() -> list[ServiceInfo]:
    """Probe surrounding services based on environment variables."""
    results: list[ServiceInfo] = []
    async with httpx.AsyncClient(timeout=PROBE_TIMEOUT) as client:
        for name, env_vars, health_path, description in _SERVICE_DEFS:
            # env_vars 逗号分隔,取第一个有值的(blade-hub 改名后新旧 env 名兼容)。
            base_url = ""
            for ev in env_vars.split(","):
                base_url = os.environ.get(ev.strip(), "").strip().rstrip("/")
                if base_url:
                    break
            if not base_url:
                continue
            online = await _probe(client, f"{base_url}{health_path}")
            results.append(ServiceInfo(name=name, url=base_url, online=online, description=description))
    return results


async def probe_network() -> NetworkEnv:
    """Probe Baidu and Google to determine network environment.

    - Google reachable → international
    - Only Baidu reachable → china
    - Neither → offline
    """
    baidu_ok = False
    google_ok = False

    async with httpx.AsyncClient(timeout=PROBE_TIMEOUT) as client:
        tasks = [
            _probe(client, "https://www.baidu.com"),
            _probe(client, "https://www.google.com"),
        ]
        baidu_ok, google_ok = await asyncio.gather(*tasks)

    if google_ok:
        result = NetworkEnv.INTERNATIONAL
    elif baidu_ok:
        result = NetworkEnv.CHINA
    else:
        result = NetworkEnv.OFFLINE

    logger.info("network probe: baidu=%s google=%s → %s", baidu_ok, google_ok, result.value)
    return result


async def _probe(client: httpx.AsyncClient, url: str) -> bool:
    try:
        resp = await client.head(url)
        return resp.status_code < 500
    except Exception:
        return False


_DEFAULT_REGISTRIES: dict[NetworkEnv, tuple[str, str]] = {
    NetworkEnv.CHINA: (
        "https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple",
        "https://registry.npmmirror.com/",
    ),
    NetworkEnv.INTERNATIONAL: (
        "https://pypi.org/simple",
        "https://registry.npmjs.org/",
    ),
}


def resolve_registry(
    *,
    configured_pip: str,
    configured_npm: str,
    network_env: NetworkEnv,
) -> tuple[str, str]:
    """Return (pip_index_url, npm_config_registry).

    Online environments use the built-in regional registries.  Configured
    values are reserved for offline deployments that provide a local mirror.
    """
    if network_env == NetworkEnv.OFFLINE:
        return configured_pip, configured_npm
    return _DEFAULT_REGISTRIES[network_env]


class NetworkEnvMonitor:
    """Periodically probes and caches the network environment and services."""

    def __init__(self, *, on_change: Callable[[NetworkEnv], None] | None = None) -> None:
        self._env = NetworkEnv.OFFLINE
        self._startup_env: NetworkEnv | None = None
        self._services: list[ServiceInfo] = []
        self._on_change = on_change
        self._task: asyncio.Task[None] | None = None

    @property
    def current(self) -> NetworkEnv:
        return self._env

    @property
    def startup(self) -> NetworkEnv:
        """Return the process-wide snapshot, or the offline fallback before start."""
        return self._startup_env or NetworkEnv.OFFLINE

    @property
    def services(self) -> list[ServiceInfo]:
        return self._services

    async def start(self) -> None:
        self._env = await probe_network()
        if self._startup_env is None:
            self._startup_env = self._env
        self._services = await probe_services()
        self._task = asyncio.create_task(self._loop())

    def stop(self) -> None:
        if self._task and not self._task.done():
            self._task.cancel()

    async def _loop(self) -> None:
        while True:
            await asyncio.sleep(PROBE_INTERVAL)
            try:
                new_env = await probe_network()
                if new_env != self._env:
                    old = self._env
                    self._env = new_env
                    logger.info("network env changed: %s → %s", old.value, new_env.value)
                    if self._on_change:
                        self._on_change(new_env)
                self._services = await probe_services()
            except Exception:
                logger.warning("network probe failed, keeping %s", self._env.value)
