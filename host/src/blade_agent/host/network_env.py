"""Auto-detect network environment by probing well-known endpoints."""

from __future__ import annotations

import asyncio
import enum
import logging
from typing import Callable

import httpx

logger = logging.getLogger(__name__)

PROBE_TIMEOUT = 3.0
PROBE_INTERVAL = 3600  # 1 hour


class NetworkEnv(enum.StrEnum):
    CHINA = "china"
    INTERNATIONAL = "international"
    OFFLINE = "offline"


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

    Uses configured values when present; falls back to defaults based on
    network environment.  Offline → empty strings (let container-local
    config take effect).
    """
    default_pip, default_npm = _DEFAULT_REGISTRIES.get(network_env, ("", ""))
    return (
        configured_pip or default_pip,
        configured_npm or default_npm,
    )


class NetworkEnvMonitor:
    """Periodically probes and caches the network environment."""

    def __init__(self, *, on_change: Callable[[NetworkEnv], None] | None = None) -> None:
        self._env = NetworkEnv.OFFLINE
        self._on_change = on_change
        self._task: asyncio.Task[None] | None = None

    @property
    def current(self) -> NetworkEnv:
        return self._env

    async def start(self) -> None:
        self._env = await probe_network()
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
            except Exception:
                logger.warning("network probe failed, keeping %s", self._env.value)
