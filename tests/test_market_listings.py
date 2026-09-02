from __future__ import annotations

import asyncio

import pytest

from blade_agent.services.app_publish import PublishService, _trim_market_listing
from blade_agent.services.blade_os_client import BladeOsResult


def test_trim_drops_governance_and_identity_fields() -> None:
    trimmed = _trim_market_listing(
        {
            "id": 7,
            "name": "考勤统计",
            "summary": "自动汇总打卡",
            "icon": {"type": "tabler", "name": "calendar", "background": "blue"},
            "owner": "wangqian",
            "status": "removed",
            "removed_reason": "违规下架",
            "installed": False,
            "is_owner": False,
            "service_id": "svc-internal-123",
        }
    )

    assert trimmed["name"] == "考勤统计"
    assert trimmed["icon"] == {"type": "tabler", "name": "calendar", "background": "blue"}
    for hidden in ("status", "removed_reason", "installed", "is_owner", "service_id"):
        assert hidden not in trimmed


class _StubOsClient:
    def __init__(self, data: object, *, ok: bool = True) -> None:
        self._data = data
        self._ok = ok
        self.calls: list[dict] = []

    async def list_market_listings(self, *, q: str, category: str, sort: str) -> BladeOsResult:
        self.calls.append({"q": q, "category": category, "sort": sort})
        return BladeOsResult(ok=self._ok, data=self._data, reason="" if self._ok else "boom")

    async def get_market_listing(self, listing_id: str) -> BladeOsResult:
        del listing_id
        return BladeOsResult(ok=self._ok, data=self._data, reason="" if self._ok else "boom")


def _service_with(client: _StubOsClient) -> PublishService:
    service = PublishService.__new__(PublishService)
    service._blade_os_client = client
    return service


def test_list_market_listings_trims_and_limits() -> None:
    client = _StubOsClient([{"id": i, "name": f"app-{i}", "removed_reason": "x"} for i in range(5)])
    result = asyncio.run(_service_with(client).list_market_listings(limit=3))

    assert len(result["items"]) == 3
    assert all("removed_reason" not in item for item in result["items"])
    assert result["items"][0]["name"] == "app-0"


def test_list_market_listings_raises_on_upstream_failure() -> None:
    from blade_agent.services.app_publish import PublishError

    client = _StubOsClient(None, ok=False)
    with pytest.raises(PublishError):
        asyncio.run(_service_with(client).list_market_listings())


def test_listing_access_returns_minimal_fields() -> None:
    client = _StubOsClient(
        {
            "name": "考勤统计",
            "status": "published",
            "service_url": "http://127.0.0.1:9000/",
            "public_url": "",
            "service_status": "running",
            "description": "长文不该出现",
        }
    )
    access = asyncio.run(_service_with(client).get_market_listing_access("7"))

    assert access == {
        "name": "考勤统计",
        "service_url": "http://127.0.0.1:9000/",
        "public_url": "",
        "service_status": "running",
    }


def test_listing_access_rejects_unpublished() -> None:
    from blade_agent.services.app_publish import PublishError

    # service token 在 blade-os 侧视同 admin，详情接口对下架条目也放行——
    # ba 这层必须自己挡，不然治理下架形同虚设。
    client = _StubOsClient(
        {"name": "已下架", "status": "removed", "service_url": "http://127.0.0.1:9000/"}
    )
    with pytest.raises(PublishError, match="不存在或已下架"):
        asyncio.run(_service_with(client).get_market_listing_access("7"))
