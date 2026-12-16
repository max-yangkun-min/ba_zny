"""Route integration tests with simulated Hub responses, no network."""
import asyncio
import importlib.util
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import HTTPException

from blade_agent.host.skills.registry import SkillRegistry
from blade_agent.server.routes import skills


@pytest.fixture
def catalog(monkeypatch):
    registry = SkillRegistry.__new__(SkillRegistry)
    registry._registry_url = "https://hub.invalid"
    monkeypatch.setattr(skills, "get_engine", lambda: SimpleNamespace(skill_registry=registry))
    monkeypatch.setattr(skills, "_registry_token_async", AsyncMock(return_value="test"))
    return SimpleNamespace(user_id="one")


@pytest.mark.parametrize("installed", [True, False])
def test_skill_routes_distinguish_empty_from_failure(monkeypatch, catalog, installed):
    responses = [403, 200]
    def handle(url, **kwargs):
        return httpx.Response(responses.pop(0), json={"skills": [], "total": 0},
                              request=httpx.Request("GET", url))
    monkeypatch.setattr(httpx, "get", handle)

    async def call():
        if installed:
            return await skills.list_installed_skills(auth=catalog)
        return await skills.list_store_skills(auth=catalog, limit=1000)

    with pytest.raises(HTTPException) as failure:
        asyncio.run(call())
    assert failure.value.status_code == 403
    assert asyncio.run(call()) == ([] if installed else {"skills": [], "total": 0, "ok": True})


def test_knowledge_list_merges_reads_and_preserves_access(monkeypatch):
    path = Path(__file__).parents[2] / "builtin/plugins/knowledge-library/server.py"
    spec = importlib.util.spec_from_file_location("knowledge_list_test", path)
    plugin = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(plugin)
    monkeypatch.setattr(plugin, "_registry_token", AsyncMock(return_value="test"))
    monkeypatch.setattr(plugin, "_hub_actor_id", AsyncMock(return_value="one"))
    calls = []

    async def proxy(path, **kwargs):
        calls.append(path)
        await asyncio.sleep(0)
        return [{"id": 1, "owner_user_id": "two"}, {"id": 2, "owner_user_id": "one"}]

    monkeypatch.setattr(plugin, "_proxy", proxy)
    auth = SimpleNamespace(user_id="one")

    async def load():
        return await asyncio.gather(*(plugin.list_knowledge_bases(scope="all", auth=auth) for _ in range(8)))

    results = asyncio.run(load())
    assert calls == ["kb?scope=all"]
    for rows in results:
        assert [row["can_open_documents"] for row in rows] == [False, True]
