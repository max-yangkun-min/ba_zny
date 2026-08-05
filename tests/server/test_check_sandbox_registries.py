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
