from __future__ import annotations

from contextlib import contextmanager
from types import SimpleNamespace
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pytest import MonkeyPatch

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import skills


class _FakeService:
    def search_hub(self, session_id: str, q: str, *, limit: int = 10):
        return {"results": [{"skill_id": f"{session_id}:{q}:{limit}"}]}

    async def install_hub_skill(self, session_id: str, skill: str):
        return {"installed": True, "skill_id": skill, "session_id": session_id}

    async def use_hub_skill(self, session_id: str, skill: str):
        return {"skill_id": skill, "session_id": session_id}

    async def update_skill(self, session_id: str, skill: str):
        return {"updated": True, "skill_id": skill, "session_id": session_id}

    async def run_skill_tool(
        self,
        session_id: str,
        skill: str,
        tool: str,
        args: dict[str, Any],
    ):
        return {"skill_id": skill, "tool_name": tool, "args": args, "session_id": session_id}

    async def list_mcp_tools(self, session_id: str, skill: str):
        return {"skill_id": skill, "session_id": session_id, "tools": []}


class _FakeSolutionRegistry:
    def __init__(self, enabled: bool = True) -> None:
        self.enabled = enabled

    def get(self, solution_id: str):
        if solution_id == "missing":
            return None
        return SimpleNamespace(skill_tools_enabled=self.enabled)


class _FakeEngine:
    def __init__(self, *, owner: str = "user-1", solution_id: str | None = None, enabled: bool = True):
        self.skill_use_service = _FakeService()
        self.solution_registry = _FakeSolutionRegistry(enabled)
        self.session = SimpleNamespace(id="s1", user_id=owner, solution_id=solution_id)
        self.tokens: list[tuple[str, str | None]] = []

    def get_session(self, session_id: str):
        return self.session if session_id == "s1" else None

    @contextmanager
    def _scoped_registry_token(self, session_id: str, token: str | None):
        self.tokens.append((session_id, token))
        yield


def _client(engine: _FakeEngine, user_id: str = "user-1") -> TestClient:
    app = FastAPI()
    app.include_router(skills.session_skills_router)
    app.dependency_overrides[skills.get_current_auth] = lambda: AuthenticatedUser(
        user_id=user_id,
        username=user_id,
        avatar_url=None,
        token="registry-token",
    )
    app.dependency_overrides[skills.get_engine] = lambda: engine
    return TestClient(app)


def test_session_skill_search_route_checks_owner_and_passes_registry_token(
    monkeypatch: MonkeyPatch,
) -> None:
    monkeypatch.setattr(skills, "get_registry_pat_for_user", lambda *_args, **_kwargs: None)
    engine = _FakeEngine()

    with _client(engine) as client:
        response = client.post("/api/sessions/s1/hub/skills:search", json={"q": "demo", "limit": 3})

    assert response.status_code == 200
    assert response.json()["results"][0]["skill_id"] == "s1:demo:3"
    assert engine.tokens == [("s1", "registry-token")]


def test_hub_skill_install_route_returns_payload() -> None:
    with _client(_FakeEngine()) as client:
        response = client.post(
            "/api/sessions/s1/hub/skills:install", json={"skill": "org/demo"}
        )

    assert response.status_code == 200
    assert response.json()["installed"] is True


def test_session_skill_use_route_returns_payload() -> None:
    with _client(_FakeEngine()) as client:
        response = client.post("/api/sessions/s1/hub/skills:use", json={"skill": "demo"})

    assert response.status_code == 200
    assert response.json() == {"skill_id": "demo", "session_id": "s1"}


def test_session_skill_update_route_returns_payload() -> None:
    with _client(_FakeEngine()) as client:
        response = client.post(
            "/api/sessions/s1/hub/skills:update", json={"skill": "org/demo"}
        )

    assert response.status_code == 200
    assert response.json() == {
        "updated": True,
        "skill_id": "org/demo",
        "session_id": "s1",
    }


def test_session_skill_run_tool_route_returns_payload() -> None:
    with _client(_FakeEngine()) as client:
        response = client.post(
            "/api/sessions/s1/skills:run-tool",
            json={"skill": "demo", "tool": "lookup", "args": {"city": "上海"}},
        )

    assert response.status_code == 200
    assert response.json()["args"] == {"city": "上海"}


def test_session_skill_mcp_tools_route_returns_payload() -> None:
    with _client(_FakeEngine()) as client:
        response = client.post(
            "/api/sessions/s1/skills:mcp-tools", json={"skill": "demo"}
        )

    assert response.status_code == 200
    assert response.json()["tools"] == []


def test_legacy_skill_adapter_routes_are_not_public_api() -> None:
    with _client(_FakeEngine()) as client:
        paths = client.get("/openapi.json").json()["paths"]

    assert "/api/sessions/{session_id}/skills:run-tool" not in paths
    assert "/api/sessions/{session_id}/skills:mcp-tools" not in paths


def test_session_skill_route_rejects_other_user() -> None:
    with _client(_FakeEngine(owner="user-2")) as client:
        response = client.post("/api/sessions/s1/hub/skills:use", json={"skill": "demo"})

    assert response.status_code == 403


def test_session_skill_route_allows_missing_solution_metadata() -> None:
    with _client(_FakeEngine(solution_id="missing")) as client:
        response = client.post("/api/sessions/s1/hub/skills:use", json={"skill": "demo"})

    assert response.status_code == 200
    assert response.json() == {"skill_id": "demo", "session_id": "s1"}
