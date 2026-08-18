"""Tests for network environment auto-detection."""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

import pytest

from blade_agent.host.network_env import (
    NetworkEnv,
    NetworkEnvMonitor,
    probe_network,
    probe_services,
    resolve_registry,
)


@pytest.mark.asyncio
async def test_probe_both_reachable_returns_international() -> None:
    with patch("blade_agent.host.network_env._probe", new_callable=AsyncMock) as mock:
        mock.side_effect = [True, True]  # baidu, google
        assert await probe_network() == NetworkEnv.INTERNATIONAL


@pytest.mark.asyncio
async def test_probe_only_baidu_returns_china() -> None:
    with patch("blade_agent.host.network_env._probe", new_callable=AsyncMock) as mock:
        mock.side_effect = [True, False]  # baidu ok, google fail
        assert await probe_network() == NetworkEnv.CHINA


@pytest.mark.asyncio
async def test_probe_only_google_returns_international() -> None:
    with patch("blade_agent.host.network_env._probe", new_callable=AsyncMock) as mock:
        mock.side_effect = [False, True]  # baidu fail, google ok
        assert await probe_network() == NetworkEnv.INTERNATIONAL


@pytest.mark.asyncio
async def test_probe_both_fail_returns_offline() -> None:
    with patch("blade_agent.host.network_env._probe", new_callable=AsyncMock) as mock:
        mock.side_effect = [False, False]
        assert await probe_network() == NetworkEnv.OFFLINE


@pytest.mark.asyncio
async def test_probe_services_uses_unified_service_endpoints(monkeypatch) -> None:
    monkeypatch.delenv("MOCK_CENTER_URL", raising=False)
    monkeypatch.setenv("BLADE_SERVICE_OS_URL", "http://bos:80/")
    monkeypatch.setenv("BLADE_SERVICE_HUB_URL", "http://bh:8010/")

    with patch("blade_agent.host.network_env._probe", new_callable=AsyncMock) as mock:
        mock.return_value = True
        services = await probe_services()

    assert [(item.name, item.url) for item in services] == [
        ("Blade OS", "http://bos:80"),
        ("Blade Hub", "http://bh:8010"),
    ]


# ---------- resolve_registry ----------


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
        monitor.stop()
