"""Tests for network environment auto-detection."""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

import pytest

from blade_agent.host.network_env import NetworkEnv, probe_network, resolve_registry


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


def test_resolve_registry_configured_takes_precedence() -> None:
    pip, npm = resolve_registry(
        configured_pip="http://custom/pypi",
        configured_npm="http://custom/npm",
        network_env=NetworkEnv.CHINA,
    )
    assert pip == "http://custom/pypi"
    assert npm == "http://custom/npm"
