"""Tests for network environment auto-detection."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, patch

import pytest

from blade_agent.host.network_env import (
    NetworkEnv,
    NetworkEnvMonitor,
    ServiceInfo,
    probe_network,
    resolve_registry,
)


@pytest.mark.asyncio
async def test_probe_both_reachable_returns_international() -> None:
    with patch("blade_agent.host.network_env._probe", new_callable=AsyncMock) as mock:
        mock.side_effect = [True, True]
        assert await probe_network() == NetworkEnv.INTERNATIONAL


@pytest.mark.asyncio
async def test_probe_only_baidu_returns_china() -> None:
    with patch("blade_agent.host.network_env._probe", new_callable=AsyncMock) as mock:
        mock.side_effect = [True, False]
        assert await probe_network() == NetworkEnv.CHINA


@pytest.mark.asyncio
async def test_probe_only_google_returns_international() -> None:
    with patch("blade_agent.host.network_env._probe", new_callable=AsyncMock) as mock:
        mock.side_effect = [False, True]
        assert await probe_network() == NetworkEnv.INTERNATIONAL


@pytest.mark.asyncio
async def test_probe_both_fail_returns_offline() -> None:
    with patch("blade_agent.host.network_env._probe", new_callable=AsyncMock) as mock:
        mock.side_effect = [False, False]
        assert await probe_network() == NetworkEnv.OFFLINE


def test_resolve_registry_china_defaults() -> None:
    pip, npm = resolve_registry(configured_pip="", configured_npm="", network_env=NetworkEnv.CHINA)
    assert "tsinghua" in pip
    assert "npmmirror" in npm


def test_resolve_registry_international_defaults() -> None:
    pip, npm = resolve_registry(configured_pip="", configured_npm="", network_env=NetworkEnv.INTERNATIONAL)
    assert "pypi.org" in pip
    assert "npmjs.org" in npm


def test_resolve_registry_offline_empty() -> None:
    pip, npm = resolve_registry(configured_pip="", configured_npm="", network_env=NetworkEnv.OFFLINE)
    assert pip == ""
    assert npm == ""


@pytest.mark.parametrize("network_env", [NetworkEnv.CHINA, NetworkEnv.INTERNATIONAL])
def test_resolve_registry_online_ignores_configured_values(
    network_env: NetworkEnv,
) -> None:
    pip, npm = resolve_registry(
        configured_pip="http://custom/pypi",
        configured_npm="http://custom/npm",
        network_env=network_env,
    )
    assert "custom" not in pip
    assert "custom" not in npm


def test_resolve_registry_offline_uses_configured_values() -> None:
    assert resolve_registry(
        configured_pip="http://custom/pypi",
        configured_npm="http://custom/npm",
        network_env=NetworkEnv.OFFLINE,
    ) == ("http://custom/pypi", "http://custom/npm")


def test_network_monitor_startup_snapshot_falls_back_to_offline_before_start() -> None:
    assert NetworkEnvMonitor().startup == NetworkEnv.OFFLINE


@pytest.mark.asyncio
async def test_network_monitor_startup_snapshot_does_not_follow_current() -> None:
    monitor = NetworkEnvMonitor()
    with (
        patch(
            "blade_agent.host.network_env.probe_network",
            new_callable=AsyncMock,
            return_value=NetworkEnv.CHINA,
        ),
        patch(
            "blade_agent.host.network_env.probe_services",
            new_callable=AsyncMock,
            return_value=[],
        ),
    ):
        await monitor.start()
    try:
        assert monitor.startup == NetworkEnv.CHINA
        monitor._env = NetworkEnv.INTERNATIONAL
        assert monitor.current == NetworkEnv.INTERNATIONAL
        assert monitor.startup == NetworkEnv.CHINA
    finally:
        await monitor.stop()


@pytest.mark.asyncio
async def test_services_publish_before_public_probe_and_cancelled_waiter_isolated(monkeypatch) -> None:
    from blade_agent.host import network_env

    release = asyncio.Event()
    service = ServiceInfo("Mock Center", "http://mock.internal", True, "演示数据")

    async def probe() -> NetworkEnv:
        await release.wait()
        return NetworkEnv.CHINA

    monkeypatch.setattr(network_env, "probe_network", probe)
    monkeypatch.setattr(network_env, "probe_services", AsyncMock(return_value=[service]))
    monitor = NetworkEnvMonitor()
    start = asyncio.create_task(monitor.start())
    try:
        # Let start schedule the two probes, then let the mock service publish.
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert monitor.services == [service]
        assert monitor.current_if_ready is None
        waiter = asyncio.create_task(monitor.wait_for_startup())
        await asyncio.sleep(0)
        waiter.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiter
        release.set()
        assert await monitor.wait_for_startup() == NetworkEnv.CHINA
        await start
        assert monitor.current_if_ready == NetworkEnv.CHINA
    finally:
        await monitor.stop(start)
