from types import SimpleNamespace

import pytest

from blade_agent.services.env_checks.check_sandbox_image import run


@pytest.mark.asyncio
async def test_sandbox_image_check_uses_bss_config_without_docker(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "127.0.0.1:9090")
    result = await run(SimpleNamespace(sandbox_image="sandbox:v1"))
    assert result[0] == "pass"
    assert "由 BSS 管理" in result[1]


@pytest.mark.asyncio
async def test_sandbox_image_check_fails_when_bss_is_not_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("BLADE_SERVICE_SANDBOX_URL", raising=False)
    result = await run(SimpleNamespace(sandbox_image="sandbox:v1"))
    assert result[0] == "fail"
    assert "BSS 地址未配置" in result[1]


@pytest.mark.asyncio
async def test_cluster_only_configuration_is_valid(monkeypatch):
    monkeypatch.delenv("BLADE_SERVICE_SANDBOX_URL", raising=False)
    monkeypatch.delenv("BLADE_SANDBOX_SERVICE_TOKEN", raising=False)
    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://os.internal")
    result = await run(SimpleNamespace(sandbox_image="sandbox:v1"))
    assert result[0] == "pass"
    assert result[2]["BLADE_SANDBOX_CLUSTER_URL"] == "http://os.internal"
