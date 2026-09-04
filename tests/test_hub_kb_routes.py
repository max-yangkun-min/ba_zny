"""`/api/sessions/{id}/hub/kb*` 代理：鉴权走会话主人、Hub 票取法同 hub/skills、状态码和 detail 原样透传。"""

from __future__ import annotations

import json
from contextlib import contextmanager
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pytest import MonkeyPatch

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import hub_kb, skills


class _FakeEngine:
    def __init__(self, *, owner: str = "user-1") -> None:
        self.session = SimpleNamespace(id="s1", user_id=owner)

    def get_session(self, session_id: str):
        return self.session if session_id == "s1" else None

    @contextmanager
    def _scoped_registry_token(self, session_id: str, token: str | None):
        yield


def _client(engine: _FakeEngine, user_id: str = "user-1") -> TestClient:
    app = FastAPI()
    app.include_router(hub_kb.hub_kb_router)
    app.dependency_overrides[hub_kb.get_current_auth] = lambda: AuthenticatedUser(
        user_id=user_id, username=user_id, avatar_url=None, token="registry-token"
    )
    app.dependency_overrides[hub_kb.get_engine] = lambda: engine
    return TestClient(app)


@pytest.fixture
def hub(monkeypatch: MonkeyPatch):
    """记录打到 Hub 的请求，并按 handler 给回包。"""
    seen: list[httpx.Request] = []
    state: dict = {"handler": lambda req: httpx.Response(200, json={"ok": True})}

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return state["handler"](req)

    monkeypatch.setenv("BLADE_SERVICE_HUB_URL", "http://hub.test")
    monkeypatch.setattr(
        hub_kb,
        "_client_factory",
        lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)),
    )
    monkeypatch.setattr(skills, "get_registry_pat_for_user_async", _none_async)
    state["seen"] = seen
    return state


async def _none_async(*_a, **_k):
    return None


def test_list_forwards_scope_and_registry_token(hub) -> None:
    hub["handler"] = lambda req: httpx.Response(200, json=[{"id": 1, "name": "k"}])
    with _client(_FakeEngine()) as c:
        r = c.get("/api/sessions/s1/hub/kb?scope=market")
    assert r.status_code == 200 and r.json() == [{"id": 1, "name": "k"}]
    req = hub["seen"][0]
    assert str(req.url) == "http://hub.test/api/kb?scope=market"
    assert req.headers["authorization"] == "Bearer registry-token"


def test_search_body_shape(hub) -> None:
    with _client(_FakeEngine()) as c:
        r = c.post(
            "/api/sessions/s1/hub/kb:search",
            json={"q": "毛利率", "top_k": 3, "kb_ids": [7]},
        )
    assert r.status_code == 200
    req = hub["seen"][0]
    assert req.url.path == "/api/kb/search"
    assert json.loads(req.content) == {"q": "毛利率", "top_k": 3, "kb_ids": [7]}


def test_upload_streams_multipart_and_keeps_content_type(hub) -> None:
    hub["handler"] = lambda req: httpx.Response(202, json=[{"id": 9}])
    with _client(_FakeEngine()) as c:
        r = c.post(
            "/api/sessions/s1/hub/kb/3/upload",
            files=[("files", ("a.md", b"# hi", "text/markdown"))],
        )
    assert r.status_code == 202 and r.json() == [{"id": 9}]
    req = hub["seen"][0]
    assert req.url.path == "/api/kb/3/upload"
    assert req.headers["content-type"].startswith("multipart/form-data; boundary=")
    assert b'filename="a.md"' in req.content and b"# hi" in req.content


def test_upload_rejects_non_multipart_and_oversize(hub) -> None:
    with _client(_FakeEngine()) as c:
        assert (
            c.post("/api/sessions/s1/hub/kb/3/upload", json={"x": 1}).status_code == 415
        )
        r = c.post(
            "/api/sessions/s1/hub/kb/3/upload",
            headers={
                "content-type": "multipart/form-data; boundary=x",
                "content-length": str(300 * 1024 * 1024),
            },
            content=b"",
        )
        assert r.status_code == 413
    assert hub["seen"] == []


def test_upload_chunked_oversize_is_cut_off_while_streaming(hub) -> None:
    """CLI 的 multipart 是 chunked（没有 Content-Length），上限只能边转发边数。"""
    hub["handler"] = lambda req: httpx.Response(202, json=[])

    def body():
        for _ in range(3):
            yield b"x" * (100 * 1024 * 1024)

    with _client(_FakeEngine()) as c:
        r = c.post(
            "/api/sessions/s1/hub/kb/3/upload",
            headers={"content-type": "multipart/form-data; boundary=x"},
            content=body(),
        )
    assert r.status_code == 413


def test_successful_hub_status_codes_are_preserved(hub) -> None:
    """Hub 说 202（已排队）就得是 202，200（已完成、带 JSON）就得是 200，不能被路由默认值盖掉。"""
    hub["handler"] = lambda req: httpx.Response(202, json={"queued": 1})
    with _client(_FakeEngine()) as c:
        r = c.post("/api/sessions/s1/hub/kb/3/refresh")
        assert r.status_code == 202 and r.json() == {"queued": 1}
    hub["handler"] = lambda req: httpx.Response(200, json={"status": "unchanged"})
    with _client(_FakeEngine()) as c:
        r = c.post("/api/sessions/s1/hub/kb/3/documents/5/refresh")
        assert r.status_code == 200 and r.json() == {"status": "unchanged"}


def test_hub_errors_pass_through_with_detail(hub) -> None:
    hub["handler"] = lambda req: httpx.Response(
        409, json={"detail": "只能安装已上架的知识库"}
    )
    with _client(_FakeEngine()) as c:
        r = c.post("/api/sessions/s1/hub/kb/3/install")
    assert r.status_code == 409 and r.json()["detail"] == "只能安装已上架的知识库"


def test_204_and_simple_posts(hub) -> None:
    hub["handler"] = lambda req: httpx.Response(204)
    with _client(_FakeEngine()) as c:
        assert c.delete("/api/sessions/s1/hub/kb/3").status_code == 204
        assert c.delete("/api/sessions/s1/hub/kb/3/documents/5").status_code == 204
        assert c.post("/api/sessions/s1/hub/kb/3/publish").status_code == 204
        assert c.post("/api/sessions/s1/hub/kb/3/refresh").status_code == 204
        assert (
            c.post("/api/sessions/s1/hub/kb/3/documents/5/refresh").status_code == 204
        )
    assert [r.url.path for r in hub["seen"]] == [
        "/api/kb/3",
        "/api/kb/3/documents/5",
        "/api/kb/3/publish",
        "/api/kb/3/refresh",
        "/api/kb/3/documents/5/refresh",
    ]


def test_other_users_session_is_forbidden(hub) -> None:
    with _client(_FakeEngine(owner="someone-else")) as c:
        assert c.get("/api/sessions/s1/hub/kb").status_code == 403
        assert c.get("/api/sessions/nope/hub/kb").status_code == 404
    assert hub["seen"] == []


def test_hub_unavailable_is_503(hub, monkeypatch: MonkeyPatch) -> None:
    monkeypatch.delenv("BLADE_SERVICE_HUB_URL")
    with _client(_FakeEngine()) as c:
        assert c.get("/api/sessions/s1/hub/kb").status_code == 503
