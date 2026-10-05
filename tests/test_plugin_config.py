"""激活适配仅接收 Go 的脱敏摘要，配置存储与权限在 Go 测试覆盖。"""
import json
from types import SimpleNamespace

import httpx
import pytest

from blade_agent.host.resources.plugin_config import PluginConfigService, PluginConfigUnavailable


@pytest.mark.asyncio
async def test_activation_summary_uses_gateway_and_preserves_expired_readiness(tmp_path, monkeypatch):
    package = tmp_path / "package"
    package.mkdir()
    (package / "plugin.json").write_text(json.dumps({"extensions": {
        "cn.com.bladeai.agent": {"config": {"schema": "./config.schema.json"}}
    }}))
    store = SimpleNamespace(validate_resource_name=lambda *_: None, get=lambda *_: object(), dir=lambda *_: package)
    config = PluginConfigService(store_for=lambda _: store)
    calls = []
    def handle(request):
        calls.append(json.loads(request.content))
        return httpx.Response(200, json={"config": {
            "state": "required", "reason": "登录已过期，请重新填写", "schema": None,
            "values": {}, "write_only": [], "revision": "2", "errors": [],
        }})
    original = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: original(transport=httpx.MockTransport(handle), **kwargs))
    assert await config.state_for_activation("s1", "demo") == "required"
    assert calls == [{"session_id": "s1", "plugin": "demo", "package": str(package)}]


@pytest.mark.asyncio
async def test_gateway_failure_keeps_plugin_unavailable(tmp_path, monkeypatch):
    (tmp_path / "plugin.json").write_text('{"extensions":{"cn.com.bladeai.agent":{"config":{}}}}')
    store = SimpleNamespace(validate_resource_name=lambda *_: None, get=lambda *_: object(), dir=lambda *_: tmp_path)
    config = PluginConfigService(store_for=lambda _: store)
    original = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: original(
        transport=httpx.MockTransport(lambda _: httpx.Response(503)), **kwargs,
    ))
    with pytest.raises(PluginConfigUnavailable):
        await config.read("s1", "demo")
    assert await config.state_for_activation("s1", "demo") == "error"
