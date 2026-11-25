"""Minimum HTTP contracts consumed by the miniapp examples."""

import json
from types import SimpleNamespace

import httpx
import pytest

from blade_agent.host.skills.registry import SkillRegistry
from blade_agent.server.app import create_app
from blade_agent.server.routes import llm, skills


@pytest.mark.asyncio
async def test_miniapp_catalog_and_installed_contract(monkeypatch, respx_mock, tmp_path, make_auth_headers):
    app = create_app(workspace=tmp_path / "workspace")
    headers = make_auth_headers(sub="member")
    monkeypatch.setattr(skills, "get_registry_pat_for_user", lambda *_args, **_kwargs: None)
    registry = SkillRegistry(registry_url="https://hub.example")
    monkeypatch.setattr(skills, "get_engine", lambda: SimpleNamespace(skill_registry=registry))
    item = {"id": "team/notes", "display_name": "纪要", "install_count": 12, "is_installed": True}
    catalog_upstream = respx_mock.get("https://hub.example/api/skills", params={"limit": 7, "offset": 0}).respond(
        json={"skills": [item], "total": 1},
    )
    installed_upstream = respx_mock.get("https://hub.example/api/me/skills").respond(json={"skills": [item]})

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers) as client:
        catalog = await client.get("/api/skill-store/catalog", params={"limit": 7})
        installed = await client.get("/api/skills/installed")

    assert catalog.status_code == installed.status_code == 200
    assert catalog.json() == {"skills": [item], "total": 1, "ok": True}
    assert installed.json() == [item]
    for upstream in (catalog_upstream, installed_upstream):
        assert upstream.calls.last.request.headers["Authorization"] == headers["Authorization"]


@pytest.mark.asyncio
async def test_miniapp_chat_completion_contract(monkeypatch, tmp_path, make_auth_headers):
    app = create_app(workspace=tmp_path / "workspace")
    headers = make_auth_headers(sub="member")
    messages = [{"role": "user", "content": "hello"}]

    def resolve_profile(model, user_id):
        assert model is None
        assert user_id == "member"
        return SimpleNamespace(
            api_base="https://model.example/v1", api_key="", extra_body={}, extra_headers={},
            model="default-model", model_auth_mode="none", request_timeout_seconds=5, verify_ssl=True,
        )

    def upstream(request):
        assert request.url.path == "/v1/chat/completions"
        assert json.loads(request.content) == {"model": "default-model", "messages": messages, "stream": False}
        return httpx.Response(200, json={
            "id": "completion", "object": "chat.completion", "created": 1, "model": "default-model",
            "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "hello back"}}],
        })

    def model_client(*, transport, **kwargs):
        return httpx.AsyncClient(transport=httpx.MockTransport(upstream), **kwargs)

    monkeypatch.setattr(llm, "resolve_profile", resolve_profile)
    monkeypatch.setattr(llm, "httpx", SimpleNamespace(AsyncClient=model_client, Timeout=httpx.Timeout))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers) as client:
        response = await client.post("/api/llm/chat/completions", json={"messages": messages, "stream": False})

    assert response.status_code == 200
    assert response.json()["choices"][0]["message"]["content"] == "hello back"
