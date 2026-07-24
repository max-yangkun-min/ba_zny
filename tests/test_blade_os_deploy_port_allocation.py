"""GET /api/deploy-to-os/allocate-port —— deploy skill 生成 compose 前先要一个真正空闲
的宿主端口,不用再靠 agent 自己瞎猜(实测真踩过 8888/9090 撞冲突的坑)。

直接调路由函数而不是走完整 FastAPI app + TestClient:这个路由不碰数据库/引擎,
唯一要测的就是它自己的范围校验 + 遍历逻辑,monkeypatch 复用自旧版 `blade deploy`
CLI 的 `_is_port_available` 就够了。
"""

from __future__ import annotations

import asyncio

import pytest
from fastapi import HTTPException

import blade_agent.server.routes.blade_os_deploy as blade_os_deploy_module
from blade_agent.server.routes.blade_os_deploy import allocate_deploy_port, get_sandbox_image


def test_allocate_deploy_port_returns_first_bindable_port(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(blade_os_deploy_module, "_is_port_available", lambda p: p == 25050)
    result = asyncio.run(allocate_deploy_port(start=25001, end=25100, _auth=None))
    assert result == {"port": 25050}


def test_allocate_deploy_port_exhausted_range_is_409(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(blade_os_deploy_module, "_is_port_available", lambda p: False)
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(allocate_deploy_port(start=25001, end=25010, _auth=None))
    assert exc_info.value.status_code == 409


def test_allocate_deploy_port_rejects_inverted_range() -> None:
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(allocate_deploy_port(start=27000, end=25001, _auth=None))
    assert exc_info.value.status_code == 422


def test_allocate_deploy_port_defaults_match_legacy_deploy_range() -> None:
    """跟老版 blade deploy CLI 用同一个默认端口区间(25001-27000),避免两套机制
    分配到重叠但语义不同的端口。"""
    from blade_agent.host.deploy.manager import DEPLOY_PORT_END, DEPLOY_PORT_START

    assert blade_os_deploy_module.DEPLOY_PORT_START == DEPLOY_PORT_START
    assert blade_os_deploy_module.DEPLOY_PORT_END == DEPLOY_PORT_END


def test_get_sandbox_image_returns_configured_tag(monkeypatch: pytest.MonkeyPatch) -> None:
    """deploy skill 生成 Dockerfile 时 FROM 这个返回值——必须是当前实际配置的沙盒
    镜像标签,不能写死,不然环境切换了(比如镜像升级版本)会跟实际不一致。"""

    class _FakeEngineConfig:
        sandbox_image = "registry.example.com/fake-sandbox:v9.9.9"

    monkeypatch.setattr(blade_os_deploy_module, "EngineConfig", _FakeEngineConfig)
    result = asyncio.run(get_sandbox_image(_auth=None))
    assert result == {"image": "registry.example.com/fake-sandbox:v9.9.9"}
