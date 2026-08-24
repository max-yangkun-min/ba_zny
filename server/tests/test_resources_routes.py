"""``/api/sessions/{id}/agents:run``:回归 F1——run_id 必须按 session 归属校验。

设计文档:blade_hub/docs/插件工作流Hook重写设计.md §3.4。
"""

from __future__ import annotations

from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host.resources.runtime import ResourceRuntime
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import resources


async def _token_none(session_id: str) -> str | None:
    return None


class _Session:
    def __init__(self, user_id: str) -> None:
        self.user_id = user_id


class _Engine:
    def __init__(self, sessions: dict[str, _Session], runtime: ResourceRuntime) -> None:
        self._sessions = sessions
        self.resources = runtime

    def get_session(self, session_id: str):
        return self._sessions.get(session_id)


def _client(engine: _Engine, monkeypatch, *, user_id: str) -> TestClient:
    app = FastAPI()
    app.include_router(resources.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: AuthenticatedUser(
        user_id=user_id, username=user_id, avatar_url=None
    )
    monkeypatch.setattr(resources, "get_engine", lambda: engine)
    return TestClient(app)


def _runtime() -> tuple[ResourceRuntime, list[str]]:
    spawned: list[str] = []

    async def spawn_fork(request):
        spawned.append(request.prompt)
        return SimpleNamespace(is_error=False, output="fork ran", metadata={}, pause=None)

    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: SimpleNamespace(),
        runtime_state_display_path=lambda sid: SimpleNamespace(),
        execution_runtime=None,
        token_for=_token_none,
        env_for=lambda sid: {},
        spawn_fork=spawn_fork,
    )
    return runtime, spawned


def test_agents_run_rejects_run_id_from_another_session(monkeypatch) -> None:
    runtime, spawned = _runtime()
    victim_run = runtime.runs.start("victim-session", "flow", "tc1")
    victim_run.context = SimpleNamespace(tool_registry=None)

    engine = _Engine(
        {"attacker-session": _Session("attacker"), "victim-session": _Session("victim")},
        runtime,
    )
    client = _client(engine, monkeypatch, user_id="attacker")

    # attacker 拥有 attacker-session(过得了 _get_owned_session),但拿到了别的会话的 run_id。
    response = client.post(
        "/api/sessions/attacker-session/agents:run",
        json={"prompt": "run as someone else"},
        headers={"X-Blade-Workflow-Run-Id": victim_run.run_id},
    )

    assert response.status_code == 422
    assert "不存在或已结束" in response.json()["detail"]
    assert spawned == []


def test_agents_run_succeeds_for_owning_session(monkeypatch) -> None:
    runtime, spawned = _runtime()
    run = runtime.runs.start("my-session", "flow", "tc1")
    run.context = SimpleNamespace(tool_registry=None)

    engine = _Engine({"my-session": _Session("me")}, runtime)
    client = _client(engine, monkeypatch, user_id="me")

    response = client.post(
        "/api/sessions/my-session/agents:run",
        json={"prompt": "hi"},
        headers={"X-Blade-Workflow-Run-Id": run.run_id},
    )

    assert response.status_code == 200
    assert spawned == ["hi"]


def test_agents_run_rejects_session_not_owned_by_caller(monkeypatch) -> None:
    runtime, spawned = _runtime()
    engine = _Engine({"someone-elses-session": _Session("owner")}, runtime)
    client = _client(engine, monkeypatch, user_id="attacker")

    response = client.post(
        "/api/sessions/someone-elses-session/agents:run",
        json={"prompt": "hi"},
        headers={"X-Blade-Workflow-Run-Id": "irrelevant"},
    )

    assert response.status_code == 403
    assert spawned == []
