"""知识库管理透传（新建/设置/上架/网盘导入）的转发契约。

只测薄转发自身的行为：请求体和 token 原样转发、上游状态码不被坍平、
网盘路径按 URL 编码拼进查询串。业务校验都在 bh，不在这里重复。
"""

from __future__ import annotations

import json
from urllib.parse import quote

import pytest
import respx
from fastapi import HTTPException

from blade_agent.server.routes import registry as reg

_HUB = "http://hub.test"


@pytest.fixture
def hub(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(reg, "normalized_registry_url", lambda: _HUB)
    monkeypatch.setattr(reg, "registry_enabled", lambda url: True)


@pytest.mark.asyncio
async def test_json_write_forwards_body_token_and_status(hub: None) -> None:
    with respx.mock(using="httpx", assert_all_called=True) as mock:
        route = mock.post(f"{_HUB}/api/kb").respond(201, json={"id": 7, "name": "a"})
        resp = await reg._proxy_json_write(
            "POST", "kb", registry_token="tok", json_body={"name": "a"}
        )
    assert resp.status_code == 201
    request = route.calls[0].request
    assert json.loads(request.content) == {"name": "a"}
    assert request.headers["Authorization"] == "Bearer tok"


@pytest.mark.asyncio
async def test_delete_passes_204_through_without_json_parsing(hub: None) -> None:
    with respx.mock(using="httpx", assert_all_called=True) as mock:
        mock.delete(f"{_HUB}/api/kb/3").respond(204)
        resp = await reg._proxy_json_write("DELETE", "kb/3", registry_token="tok")
    assert resp.status_code == 204
    assert not resp.body


@pytest.mark.asyncio
async def test_upstream_conflict_status_is_preserved(hub: None) -> None:
    # publish 状态机不符时 bh 回 409，前端要拿到原状态码提示，不能坍成 502。
    with respx.mock(using="httpx", assert_all_called=True) as mock:
        mock.post(f"{_HUB}/api/kb/3/publish").respond(409, text="wrong state")
        with pytest.raises(HTTPException) as exc:
            await reg._proxy_json_write("POST", "kb/3/publish", registry_token="tok")
    assert exc.value.status_code == 409


@pytest.mark.asyncio
async def test_upstream_json_detail_is_unwrapped(hub: None) -> None:
    # bh 的错误体是 {"detail": 人话}，要拆出来给用户，不能把整串 JSON 当文案。
    with respx.mock(using="httpx", assert_all_called=True) as mock:
        mock.post(f"{_HUB}/api/kb").respond(409, json={"detail": "已有同名知识库: 产品手册"})
        with pytest.raises(HTTPException) as exc:
            await reg._proxy_json_write("POST", "kb", registry_token="tok", json_body={})
    assert exc.value.detail == "已有同名知识库: 产品手册"


@pytest.mark.asyncio
async def test_slow_netdisk_forwards_use_upload_timeout(
    hub: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    # from-bos / 整库 refresh / 单文档 refresh 在 bh 侧都是同步拷完才响应，
    # 走默认 10s 超时会在大文件场景稳定 504。
    seen: list[float] = []
    original = reg._proxy_json_write

    async def spy(method, target, *, registry_token=None, json_body=None, timeout=reg._TIMEOUT_SECONDS):
        seen.append(timeout)
        return None

    async def fake_token(auth):
        return "tok"

    monkeypatch.setattr(reg, "_proxy_json_write", spy)
    monkeypatch.setattr(reg, "_registry_token", fake_token)
    await reg.import_kb_documents_from_netdisk(3, {"paths": ["a"]}, auth=object())
    await reg.refresh_knowledge_base_from_netdisk(3, auth=object())
    await reg.refresh_knowledge_base_document(3, 5, auth=object())
    assert seen == [reg._UPLOAD_TIMEOUT_SECONDS] * 3
    assert original is not None


@pytest.mark.asyncio
async def test_netdisk_listing_percent_encodes_path(
    hub: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: dict[str, str] = {}

    async def fake_proxy(target: str, *, registry_token: str | None = None):
        seen["target"] = target
        return {"path": "", "items": []}

    async def fake_token(auth):
        return "tok"

    monkeypatch.setattr(reg, "_proxy", fake_proxy)
    monkeypatch.setattr(reg, "_registry_token", fake_token)
    tricky = "项目资料/a b&c#d"
    await reg.list_kb_netdisk_files(path=tricky, auth=object())
    assert seen["target"] == f"kb/bos/files?path={quote(tricky, safe='')}"


@pytest.mark.asyncio
async def test_external_create_gets_the_slow_timeout(
    hub: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 带 platform_id 的建库，bh 会同步去外部平台建远端库（WeKnora 客户端单次就允许
    # 30s）。默认 10s 会让我们先 504，而 bh 那边库已经建好并落库了——用户看到"创建
    # 失败"，重试又撞重名。本机建库不碰外部服务，维持默认超时。
    seen: list[float] = []

    async def spy(method, target, *, registry_token=None, json_body=None, timeout=reg._TIMEOUT_SECONDS):
        seen.append(timeout)
        return None

    async def fake_token(auth):
        return "tok"

    monkeypatch.setattr(reg, "_proxy_json_write", spy)
    monkeypatch.setattr(reg, "_registry_token", fake_token)
    await reg.create_knowledge_base({"name": "外部库", "platform_id": 3}, auth=object())
    await reg.create_knowledge_base({"name": "本机库"}, auth=object())
    await reg.create_knowledge_base({"name": "显式本机", "platform_id": None}, auth=object())
    assert seen == [reg._UPLOAD_TIMEOUT_SECONDS, reg._TIMEOUT_SECONDS, reg._TIMEOUT_SECONDS]


@pytest.mark.asyncio
async def test_external_delete_and_reindex_get_the_slow_timeout(
    hub: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 外部库的删库 / 删文档 / 重建，bh 都要等平台侧真的删掉才返回（WeKnora 一直轮询
    # 到远端 404，上限 20s）。默认 10s 会让我们先 504，而 bh 那边其实删成功了——页面
    # 还留着已经不存在的库或文档。端点拿不到库的引擎，所以统一按慢转发给足时间。
    json_seen: list[float] = []
    write_seen: list[float] = []

    async def spy_json(method, target, *, registry_token=None, json_body=None, timeout=reg._TIMEOUT_SECONDS):
        json_seen.append(timeout)
        return None

    async def spy_write(method, target, *, registry_token=None, timeout=reg._TIMEOUT_SECONDS):
        write_seen.append(timeout)

    async def fake_token(auth):
        return "tok"

    monkeypatch.setattr(reg, "_proxy_json_write", spy_json)
    monkeypatch.setattr(reg, "_proxy_write", spy_write)
    monkeypatch.setattr(reg, "_registry_token", fake_token)
    await reg.delete_knowledge_base(3, auth=object())
    await reg.reindex_knowledge_base_document(3, 5, auth=object())
    await reg.delete_knowledge_base_document(3, 5, auth=object())
    assert json_seen == [reg._UPLOAD_TIMEOUT_SECONDS] * 2
    assert write_seen == [reg._UPLOAD_TIMEOUT_SECONDS]
