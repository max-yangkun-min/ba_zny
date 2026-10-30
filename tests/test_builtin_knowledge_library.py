"""The bundled library keeps Hub authority and the generic plugin contract."""
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth
from blade_agent.server import service_auth
from blade_agent.server.routes import registry
from blade_agent.server.routes import resources


@pytest.mark.asyncio
async def test_builtin_activation_checks_owner_without_store_or_sandbox(monkeypatch):
    owned = []
    engine = SimpleNamespace(resources=SimpleNamespace(sync=SimpleNamespace(version=lambda session: 7)))
    monkeypatch.setattr(resources, "get_engine", lambda: engine)
    monkeypatch.setattr(resources, "_get_owned_session", lambda *args: owned.append(args[1:]))
    auth = AuthenticatedUser("alice", "Alice", None)
    result = await resources.set_session_plugin_activation(
        "owned", "knowledge-library", resources.PluginActivationRequest(active=True), auth
    )
    assert owned == [("owned", "alice")]
    assert result["plugin"]["active"] and result["plugin"]["status"] == "valid"
    with pytest.raises(resources.HTTPException, match="409"):
        await resources.set_session_plugin_activation(
            "owned", "knowledge-library", resources.PluginActivationRequest(active=False), auth
        )


@pytest.fixture
def library(monkeypatch):
    spec = importlib.util.spec_from_file_location("builtin_library_test", Path(__file__).parents[1] / "builtin/plugins/knowledge-library/server.py")
    plugin = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(plugin)
    monkeypatch.setattr(plugin, "normalized_registry_url", lambda: "https://hub.invalid")
    monkeypatch.setattr(registry, "normalized_registry_url", lambda: "https://hub.invalid")
    requests = []

    def upstream(request):
        requests.append(request)
        assert request.headers["authorization"] == "Bearer account-alice"
        if request.url.path == "/api/kb/4/documents":
            offset, limit = int(request.url.params["offset"]), int(request.url.params["limit"])
            return httpx.Response(200, json=[{"id": i, "status": "ready"} for i in range(201)][offset:offset + limit])
        if request.url.path == "/api/kb/search":
            return httpx.Response(200, json={"hits": [{"chunk_id": i, "title": "英文资料", "text": "Original source", "kb_id": 4} for i in range(30)]})
        if request.method == "POST":
            return httpx.Response(202, json={"status": "queued"})
        if request.method == "DELETE":
            return httpx.Response(204)
        if request.url.path == "/api/kb/4":
            return httpx.Response(200, json={"id": 4, "name": "资料", "description": "已有库"})
        return httpx.Response(200, json=[{"id": 4, "name": "资料", "description": None}])

    original = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: original(**kwargs, transport=httpx.MockTransport(upstream)))
    async def pat(user_id, **kwargs):
        assert user_id == "alice"
        return "account-alice"
    monkeypatch.setattr(plugin, "get_registry_pat_for_user_async", pat)
    async def token(auth):
        return auth.token
    monkeypatch.setattr(plugin, "_registry_token", token)
    app = FastAPI()
    app.include_router(plugin.router)
    app.dependency_overrides[get_current_auth] = lambda: AuthenticatedUser("alice", "Alice", None, token="account-alice")
    # Authentication itself is exercised separately; RPC tests model the trusted Go caller.
    app.dependency_overrides[service_auth.require_service_auth] = lambda: None
    with TestClient(app) as client:
        yield plugin, client, requests


def test_management_keeps_upstream_status_and_upload_limit(library):
    plugin, client, requests = library
    assert client.post("/api/registry/kb", json={"name": "新库"}).status_code == 202
    assert client.delete("/api/registry/kb/4").status_code == 204
    before = len(requests)
    response = client.post("/api/registry/kb/4/upload", content=b"x", headers={"content-type": "multipart/form-data; boundary=test", "content-length": str(plugin._KB_MAX_UPLOAD_BYTES + 1)})
    assert response.status_code == 413
    assert len(requests) == before
    assert client.post("/api/registry/kb/4/upload", files={"files": ("notes.pdf", b"pdf")}).status_code == 202


def test_plugin_candidates_context_and_evidence(library):
    _, client, _ = library
    def call(name, args):
        response = client.post("/internal/runner/knowledge-library", json={"session_id": "owned", "user_id": "alice", "method": "tools/call", "params": {"name": name, "arguments": args}})
        assert response.status_code == 200, response.text
        return response.json()
    result = call("mention_search", {"query": "资料"})
    assert json.loads(result["content"][0]["text"])["items"][0] == {"id": "4", "label": "资料", "description": ""}
    result = call("read_selected", {"ids": ["4"]})
    assert "ID 4" in json.loads(result["content"][0]["text"])["text"]
    result = call("search", {"q": "Original", "kb_ids": [4], "top_k": 30, "user_id": "bob"})
    assert result["_meta"]["cn.com.bladeai.agent/evidence"] == [{"id": str(i), "title": "英文资料", "text": "Original source"} for i in range(20)]
    response = client.post("/internal/runner/knowledge-library", json={"session_id": "owned", "user_id": "alice", "method": "tools/call", "params": {"name": "search", "arguments": {"q": "", "user_id": "bob"}}})
    assert response.status_code == 422


def test_plugin_rpc_requires_service_auth(library):
    _, client, _ = library
    client.app.dependency_overrides.pop(service_auth.require_service_auth)
    response = client.post("/internal/runner/knowledge-library", json={"session_id": "owned", "user_id": "bob", "method": "tools/list"})
    assert response.status_code == 401


def test_tool_catalog_matches_plugin_schemas(library):
    plugin, _, _ = library
    catalog = json.loads(Path(plugin.__file__).with_name("tools.json").read_text())
    assert catalog == {"tools": [{"name": name, "description": description, "inputSchema": model.model_json_schema()}
                               for name, (model, description) in plugin.TOOL_ARGUMENTS.items()]}


def test_document_listing_crosses_page_boundary_with_same_account(library):
    _, client, requests = library
    for tool in (False, True):
        collected = []
        for offset in (0, 200):
            if tool:
                response = client.post("/internal/runner/knowledge-library", json={
                    "session_id": "owned", "user_id": "alice", "method": "tools/call",
                    "params": {"name": "list_documents", "arguments": {"kb_id": 4, "offset": offset, "limit": 200}},
                })
                assert response.status_code == 200, response.text
                page = json.loads(response.json()["content"][0]["text"])
            else:
                response = client.get(f"/api/registry/kb/4/documents?offset={offset}&limit=200")
                assert response.status_code == 200
                page = response.json()
            collected.extend(item["id"] for item in page)
        assert collected == list(range(201))
    assert len(requests) == 4
    assert client.get("/api/registry/kb/4/documents?offset=-1").status_code == 422
    assert client.get("/api/registry/kb/4/documents?limit=1001").status_code == 422
