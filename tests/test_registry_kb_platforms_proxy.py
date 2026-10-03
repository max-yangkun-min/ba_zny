"""`/api-registry/kb/platforms` 透传：建库对话框据此显示「存放位置」。

重点是路由顺序——它和 `/api-registry/kb/{kb_id}` 都是两段路径，`{kb_id}` 声明成
int，先注册就会拿 "platforms" 去转换并直接 422，请求根本到不了这个 handler。
这类错误不会报错，只表现为「存放位置」永远不出现，所以用真实 ASGI 匹配来兜。
"""

from __future__ import annotations

import pytest
import respx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import registry as reg

_HUB = "http://hub.test"


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.setattr(reg, "normalized_registry_url", lambda: _HUB)
    monkeypatch.setattr(reg, "registry_enabled", lambda url: True)

    async def _pat(user_id: str, *, bearer_token: str | None = None) -> str | None:
        return None

    monkeypatch.setattr(reg, "get_registry_pat_for_user_async", _pat)
    app = FastAPI()
    app.include_router(reg.router)
    app.dependency_overrides[reg.get_current_auth] = lambda: AuthenticatedUser(
        user_id="u1", username="u1", avatar_url=None, token="tok"
    )
    return TestClient(app)


@pytest.mark.parametrize("prefix", ["/api-registry", "/api/registry"], ids=["dash", "slash"])
def test_platforms_reaches_hub_instead_of_kb_id_route(client: TestClient, prefix: str) -> None:
    rows = [{"id": 1, "engine": "weknora", "name": "现场 WeKnora"}]
    with respx.mock(using="httpx", assert_all_called=True) as mock:
        # Keep the in-process ASGI request on TestClient's own transport.
        mock.route(host="testserver").pass_through()
        route = mock.get(f"{_HUB}/api/kb/platforms").respond(200, json=rows)
        resp = client.get(f"{prefix}/kb/platforms")
    # 被 /kb/{kb_id} 抢走的话这里是 422，而不是上游那份平台列表
    assert resp.status_code == 200
    assert resp.json() == rows
    assert route.calls[0].request.headers["Authorization"] == "Bearer tok"


def test_numeric_kb_id_still_routes_to_detail(client: TestClient) -> None:
    # 反向保证：插在前面的 platforms 路由没把正常的数字 id 详情请求截胡
    with respx.mock(using="httpx", assert_all_called=True) as mock:
        # Keep the in-process ASGI request on TestClient's own transport.
        mock.route(host="testserver").pass_through()
        mock.get(f"{_HUB}/api/kb/7").respond(200, json={"id": 7, "name": "产品手册"})
        resp = client.get("/api-registry/kb/7")
    assert resp.status_code == 200
    assert resp.json()["id"] == 7


def test_no_platforms_registered_returns_empty_list(client: TestClient) -> None:
    # 没登记任何外部平台是常态（默认部署就是），前端据此不显示「存放位置」
    with respx.mock(using="httpx", assert_all_called=True) as mock:
        # Keep the in-process ASGI request on TestClient's own transport.
        mock.route(host="testserver").pass_through()
        mock.get(f"{_HUB}/api/kb/platforms").respond(200, json=[])
        resp = client.get("/api-registry/kb/platforms")
    assert resp.status_code == 200
    assert resp.json() == []
