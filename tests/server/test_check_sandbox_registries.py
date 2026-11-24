from __future__ import annotations

import pytest

from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.network_env import NetworkEnv
from blade_agent.services.env_checks import check_sandbox_registries, make_runners


@pytest.mark.parametrize(
    "network_env",
    [NetworkEnv.CHINA, NetworkEnv.INTERNATIONAL],
)
@pytest.mark.asyncio
async def test_online_network_skips_ignored_custom_registries(
    monkeypatch: pytest.MonkeyPatch,
    network_env: NetworkEnv,
) -> None:
    config = EngineConfig(
        sandbox_pip_index_url="http://stale.internal/pypi",
        sandbox_npm_config_registry="http://stale.internal/npm",
    )

    def fail_new_client(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("ignored custom registries must not be probed")

    monkeypatch.setattr(check_sandbox_registries, "new_client", fail_new_client)
    runner = make_runners(network_env=network_env)["sandbox_registries"]

    status, message, check_config, recommendation = await runner(config)

    assert status == "skip"
    assert "已忽略自定义包源" in message
    assert check_config == {
        "SANDBOX_PIP_INDEX_URL": "http://stale.internal/pypi",
        "SANDBOX_NPM_CONFIG_REGISTRY": "http://stale.internal/npm",
    }
    assert recommendation == ""


@pytest.mark.asyncio
async def test_offline_network_checks_configured_local_registries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requested_urls: list[str] = []

    class FakeResponse:
        status_code = 200

    class FakeClient:
        async def __aenter__(self) -> FakeClient:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def get(self, url: str) -> FakeResponse:
            requested_urls.append(url)
            return FakeResponse()

    monkeypatch.setattr(
        check_sandbox_registries,
        "new_client",
        lambda **_kwargs: FakeClient(),
    )
    config = EngineConfig(
        sandbox_pip_index_url="http://nexus.internal/pypi",
        sandbox_npm_config_registry="http://nexus.internal/npm",
    )
    runner = make_runners(network_env=NetworkEnv.OFFLINE)["sandbox_registries"]

    status, message, _check_config, recommendation = await runner(config)

    assert status == "pass"
    assert message == "PIP 源、NPM 源可达"
    assert requested_urls == [
        "http://nexus.internal/pypi",
        "http://nexus.internal/npm",
    ]
    assert recommendation == ""


@pytest.mark.asyncio
async def test_only_registry_check_waits_for_shared_network_probe(monkeypatch) -> None:
    import asyncio
    from types import SimpleNamespace

    from blade_agent.host import network_env
    from blade_agent.server.routes import env

    ready = asyncio.Event()
    release = asyncio.Event()
    checked = []

    async def probe() -> NetworkEnv:
        ready.set()
        await release.wait()
        return NetworkEnv.CHINA

    async def no_services():
        return []

    def runners(*, network_env):
        async def fast(_cfg):
            return "pass", "finished-before-network", {}, ""

        async def registries(_cfg):
            checked.append(network_env)
            return "skip", "network-resolved", {}, ""

        return {"other": fast, "sandbox_registries": registries}

    monkeypatch.setattr(network_env, "probe_network", probe)
    monkeypatch.setattr(network_env, "probe_services", no_services)
    monkeypatch.setattr(env, "CHECK_ORDER", ["other", "sandbox_registries"])
    monkeypatch.setattr(env, "_build_init_event", lambda: "init")
    monkeypatch.setattr(env, "make_runners", runners)
    monitor = network_env.NetworkEnvMonitor()
    config = EngineConfig()
    monkeypatch.setattr(env, "get_engine", lambda: SimpleNamespace(_config=config, _network_monitor=monitor))
    start = asyncio.create_task(monitor.start())
    stream = env._run_checks(config, monitor=monitor)
    try:
        await ready.wait()
        assert await anext(stream) == "init"
        assert '"running"' in await anext(stream)
        assert '"running"' in await anext(stream)
        assert "finished-before-network" in await anext(stream)
        recheck = asyncio.create_task(env.recheck_single("sandbox_registries"))
        await asyncio.sleep(0)
        assert not recheck.done()
        await stream.aclose()
        assert not start.done()
        release.set()
        assert (await recheck)["status"] == "skip"
        assert checked == [NetworkEnv.CHINA]
    finally:
        await stream.aclose()
        await monitor.stop(start)
