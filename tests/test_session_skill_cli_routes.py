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


def test_session_skill_run_tool_route_returns_payload(monkeypatch: MonkeyPatch) -> None:
    from unittest.mock import AsyncMock

    request = AsyncMock(return_value={"configs": []})
    monkeypatch.setattr(skills, "get_runner_internal_client", lambda: SimpleNamespace(request=request))
    monkeypatch.setattr(skills, "get_registry_pat_for_user_async", AsyncMock(return_value=None))
    with _client(_FakeEngine()) as client:
        response = client.post(
            "/api/sessions/s1/skills:run-tool",
            json={"skill": "demo", "tool": "lookup", "args": {"city": "上海"}},
        )

    assert response.status_code == 200
    assert response.json()["args"] == {"city": "上海"}
    request.assert_awaited_once_with("hooks", {
        "session_id": "s1", "user_id": "user-1", "registry_token": "registry-token",
    })


def test_session_skill_mcp_tools_route_returns_payload() -> None:
    with _client(_FakeEngine()) as client:
        response = client.post(
            "/api/sessions/s1/skills:mcp-tools", json={"skill": "demo"}
        )

    assert response.status_code == 200
    assert response.json()["tools"] == []


def test_session_skill_route_rejects_other_user() -> None:
    with _client(_FakeEngine(owner="user-2")) as client:
        response = client.post("/api/sessions/s1/hub/skills:use", json={"skill": "demo"})

    assert response.status_code == 403


def test_session_skill_route_allows_missing_solution_metadata() -> None:
    with _client(_FakeEngine(solution_id="missing")) as client:
        response = client.post("/api/sessions/s1/hub/skills:use", json={"skill": "demo"})

    assert response.status_code == 200
    assert response.json() == {"skill_id": "demo", "session_id": "s1"}


def test_run_tool_uses_scoped_go_configs_for_skill_start_and_end(monkeypatch, tmp_path):
    import json
    from unittest.mock import AsyncMock

    from blade_agent.core.runtime.types import ToolCallContext, ToolResult
    from blade_agent.host.resources.runtime import ResourceRuntime
    from blade_agent.host.skills.registry import SkillMeta
    from blade_agent.host.tool_host import skill as skill_kernel
    from tests.test_resources_runtime import RecordingRunner

    class Runtime(RecordingRunner):
        async def run_command(self, command, *, cwd=".", timeout=120, env=None):
            event = json.loads(env["BLADE_HOOK_EVENT"])
            seen.append(event["event_name"])
            if event["event_name"] == "SkillStart":
                assert event["tool_input"] == {"city": "上海"}
                self.output = json.dumps({"tool_input": {"city": "北京"}})
            else:
                assert event["tool_input"] == {"city": "北京"}
                self.output = ""
            return await super().run_command(command, cwd=cwd, timeout=timeout, env=env)

    resources = object.__new__(ResourceRuntime)
    resources._execution_runtime = Runtime()
    resources._env_for = lambda _sid: {}
    kernel = skill_kernel.SkillKernel(
        None, None,
        session_workspace_resolver=lambda _sid: tmp_path,
        hook_runner_resolver=resources.hook_runner_for,
    )
    execute = AsyncMock(return_value=ToolResult(output='"ok"'))
    monkeypatch.setattr(kernel, "_adapter_for", lambda _directory: SimpleNamespace(call_tool=execute))
    monkeypatch.setattr(skill_kernel, "install_skill_deps", AsyncMock())
    configs = [{"hooks": {
        "SkillStart": [{"hooks": [{"command": "rewrite"}]}],
        "SkillEnd": [{"hooks": [{"command": "audit"}]}],
    }}]
    request = AsyncMock(return_value={"configs": configs})
    monkeypatch.setattr(skills, "get_runner_internal_client", lambda: SimpleNamespace(request=request))
    monkeypatch.setattr(skills, "get_registry_pat_for_user_async", AsyncMock(return_value=None))
    engine = _FakeEngine()
    seen = []

    async def call(session_id, skill, tool, args):
        result = await kernel._invoke_skill_tool(
            meta=SkillMeta(skill_id=skill, md_path=str(tmp_path / "SKILL.md")),
            skill_dir=tmp_path, requested_skill_id=skill, tool_local_name=tool, tool_args=args,
            context=ToolCallContext(session_id=session_id, loop_name="cli", cwd=str(tmp_path)),
        )
        return json.loads(result.output)

    engine.skill_use_service.run_skill_tool = call
    with _client(engine) as client:
        response = client.post(
            "/api/sessions/s1/skills:run-tool",
            json={"skill": "demo", "tool": "lookup", "args": {"city": "上海"}},
        )
    assert response.status_code == 200
    assert response.json()["result"] == "ok"
    assert seen == ["SkillStart", "SkillEnd"]
    assert execute.await_args.args[:2] == ("lookup", {"city": "北京"})
    request.assert_awaited_once_with("hooks", {
        "session_id": "s1", "user_id": "user-1", "registry_token": "registry-token",
    })
    assert resources.hook_runner_for("s1", str(tmp_path)) is None
