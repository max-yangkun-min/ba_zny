"""GET /api/deploy-to-os/search-icons —— 部署时从 blade-os 受控图标库浏览图标,
取代把整份图标名单硬编码进 deploy skill 提示词的做法(见 SKILL.md 第 5 步)。

跟 allocate-port/sandbox-image 一样,直接调路由函数而不是走完整 FastAPI app +
TestClient——路由本身只是"参数校验 + 转发到 PublishService.search_icons + 错误
映射",不做任何语义打分/关键词匹配,用一个假 service 就够覆盖。
"""

from __future__ import annotations

import asyncio

import pytest
from fastapi import HTTPException

from blade_agent.server.routes.blade_os_deploy import search_deploy_to_os_icons
from blade_agent.services.app_publish import PublishError


class _FakeSearchService:
    def __init__(self, *, data: dict | None = None, error: str | None = None) -> None:
        self._data = data or {"results": []}
        self._error = error
        self.calls: list[str | None] = []

    async def search_icons(self, *, category: str | None = None) -> dict:
        self.calls.append(category)
        if self._error:
            raise PublishError(self._error)
        return self._data


def test_search_deploy_to_os_icons_returns_candidates() -> None:
    service = _FakeSearchService(
        data={"results": [{"name": "calendar", "category": "办公效率", "tags": ["schedule"]}]},
    )
    result = asyncio.run(
        search_deploy_to_os_icons(category="办公效率", _auth=None, service=service)  # type: ignore[arg-type]
    )
    assert result["results"][0]["name"] == "calendar"
    assert service.calls == ["办公效率"]


def test_search_deploy_to_os_icons_defaults_category_to_none() -> None:
    service = _FakeSearchService()
    asyncio.run(search_deploy_to_os_icons(category=None, _auth=None, service=service))  # type: ignore[arg-type]
    assert service.calls == [None]


def test_search_deploy_to_os_icons_maps_publish_error() -> None:
    service = _FakeSearchService(error="图标检索失败：不可达")
    with pytest.raises(HTTPException):
        asyncio.run(search_deploy_to_os_icons(category=None, _auth=None, service=service))  # type: ignore[arg-type]
