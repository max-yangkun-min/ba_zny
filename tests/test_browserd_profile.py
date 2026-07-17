"""浏览器登录态持久化（WP4）的针对性测试。

重点守：① 开关关闭时不注入任何 profile 环境变量（保持临时 profile 现状）；
② 开启时下发 BROWSERD_PROFILE / BROWSERD_PROFILE_TTL；③ TTL 空值按「永不过期」
显式传 "0"（防止 Go 侧落回自己的 168h 默认值）；④ env 确实随 exec_run 下发。
profile 目录的 TTL 清理/锁清理逻辑在 browserd Go 单测（browserd/profile_test.go）。
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.sandbox._docker_browserd import (
    BROWSERD_PROFILE_CONTAINER_PATH,
    DockerBrowserdMixin,
)


def _mixin(**config: Any) -> DockerBrowserdMixin:
    m = DockerBrowserdMixin()
    m._config = SimpleNamespace(**config)
    m._session_id = "test-wp4"
    m.CONTAINER_SESSION_DIR = "/root/智能助手工作空间/test-wp4"
    return m


def test_browserd_env_disabled_by_default() -> None:
    m = _mixin(browser_persist_profile=False, browser_profile_ttl="168h")
    assert m._browserd_env() is None


def test_browserd_env_enabled() -> None:
    m = _mixin(browser_persist_profile=True, browser_profile_ttl="168h")
    assert m._browserd_env() == {
        "BROWSERD_PROFILE": BROWSERD_PROFILE_CONTAINER_PATH,
        "BROWSERD_PROFILE_TTL": "168h",
    }


@pytest.mark.parametrize("ttl", ["", "0", None])
def test_browserd_env_empty_ttl_means_no_expiry(ttl: str | None) -> None:
    # 空/0 = 永不过期：必须显式传 "0"，不传的话 Go 侧会落回自己的 168h 默认
    m = _mixin(browser_persist_profile=True, browser_profile_ttl=ttl)
    env = m._browserd_env()
    assert env is not None
    assert env["BROWSERD_PROFILE_TTL"] == "0"


@pytest.mark.asyncio
async def test_start_browserd_passes_env_to_exec_run() -> None:
    m = _mixin(browser_persist_profile=True, browser_profile_ttl="24h")
    captured: dict[str, Any] = {}

    def exec_run(**kwargs: Any) -> Any:
        captured.update(kwargs)
        return SimpleNamespace(exit_code=0, output=b"")

    async def to_thread(fn: Any, *args: Any, **kwargs: Any) -> Any:
        return fn(*args, **kwargs)

    container = SimpleNamespace(exec_run=exec_run)
    await m._start_browserd_process(container, to_thread)  # type: ignore[arg-type]
    assert captured["environment"] == {
        "BROWSERD_PROFILE": BROWSERD_PROFILE_CONTAINER_PATH,
        "BROWSERD_PROFILE_TTL": "24h",
    }
    assert captured["workdir"] == m.CONTAINER_SESSION_DIR


@pytest.mark.asyncio
async def test_start_browserd_no_env_when_disabled() -> None:
    m = _mixin(browser_persist_profile=False)
    captured: dict[str, Any] = {}

    def exec_run(**kwargs: Any) -> Any:
        captured.update(kwargs)
        return SimpleNamespace(exit_code=0, output=b"")

    async def to_thread(fn: Any, *args: Any, **kwargs: Any) -> Any:
        return fn(*args, **kwargs)

    container = SimpleNamespace(exec_run=exec_run)
    await m._start_browserd_process(container, to_thread)  # type: ignore[arg-type]
    assert captured["environment"] is None
