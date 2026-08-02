from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host.sessions import SessionStatus
from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    HubSolutionRef,
    SolutionNotFound,
)
from blade_agent.server import deps
from blade_agent.server.routes import sessions, sessions_helpers


class _FakeSessionManager:
    def read_primary_skill_snapshot(self, session_id: str):
        return None

    def read_session_setup_snapshot(self, session_id: str):
        return {
            "biz_role_id": "frontend",
            "role_setup_dir": "/private/role/path",
            "prompt_source": "/private/prompt.md",
        }

    def read_preview_url(self, session_id: str):
        return None


class _FakeSolutionRegistry:
    def __init__(self, *, missing: bool = False) -> None:
        self.missing = missing

    def get(self, solution_id: str):
        if self.missing:
            raise SolutionNotFound(f"solution {solution_id!r} not found")
        return SimpleNamespace(
            id=solution_id,
            name="Default",
            version="0.1.0",
            description="Default solution",
            layout_type="default",
            initial_message=None,
            roles=(
                SimpleNamespace(
                    id="frontend",
                    name="前端开发",
                    description="",
                    layout_type="skill-editor",
                    initial_message="前端开场",
                ),
                SimpleNamespace(id="pm", name="产品经理", description=""),
            ),
        )


class _FakeEngine:
    def __init__(self, session, *, missing_solution: bool = False) -> None:
        self._session = session
        self.solution_registry = _FakeSolutionRegistry(missing=missing_solution)
        self.session_manager = _FakeSessionManager()

    def get_session(self, session_id: str):
        if session_id != "session-1":
            return None
        return self._session

    def get_session_solution(self, session_id: str):
        # 模拟 host.engine.Engine.get_session_solution:先查 session-local,
        # 再 fallback 到 registry;registry miss 归一化成 None,跟真实实现一致。
        solution_id = getattr(self._session, "solution_id", None)
        if not solution_id:
            return None
        try:
            return self.solution_registry.get(solution_id)
        except SolutionNotFound:
            return None


def _session(**overrides):
    defaults = dict(
        id="session-1",
        intent="demo",
        status=SessionStatus.CREATED,
        created_at=datetime(2026, 5, 6, tzinfo=timezone.utc),
        updated_at=datetime(2026, 5, 6, tzinfo=timezone.utc),
        plan_summary=None,
        user_id="user-1",
        solution_id="skill_editor",
        solution_ref=BuiltinSolutionRef(name="skill_editor"),
        biz_role_id="frontend",
        template_id=None,
        shared=False,
        primary_skill_id=None,
        bound_skill_id=None,
    )
    defaults.update(overrides)
    return SimpleNamespace(**defaults)


def _client(engine: _FakeEngine, monkeypatch, user_id: str = "user-1", whitelist=None) -> TestClient:
    app = FastAPI()
    app.include_router(sessions.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: user_id
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    role_whitelist = whitelist or (lambda uid, solution_id: None)
    def fake_user_db():
        return SimpleNamespace(get_biz_role_whitelist=role_whitelist)
    monkeypatch.setattr(sessions, "get_user_db", fake_user_db)
    monkeypatch.setattr(sessions_helpers, "get_user_db", fake_user_db)
    return TestClient(app)


def test_get_session_returns_solution_manifest_subset(monkeypatch) -> None:
    engine = _FakeEngine(_session())

    with _client(engine, monkeypatch) as client:
        response = client.get("/api/sessions/session-1")

    assert response.status_code == 200
    payload = response.json()
    assert payload["solution_id"] == "skill_editor"
    assert payload["solution_ref"] == {"source": "builtin", "name": "skill_editor"}
    assert payload["template_id"] is None
    assert payload["solution"] == {
        "id": "skill_editor",
        "name": "Default",
        "version": "0.1.0",
        "description": "Default solution",
        "layout_type": "skill-editor",
        "initial_message": "前端开场",
        "data": None,
        "ui_config": None,
        "roles": [
            {
                "id": "frontend",
                "name": "前端开发",
                "description": "",
                "version": "",
                "layout_type": "skill-editor",
                "initial_message": "前端开场",
            },
            {
                "id": "pm",
                "name": "产品经理",
                "description": "",
                "version": "",
                "layout_type": "default",
                "initial_message": None,
            },
        ],
    }
    assert payload["session_setup"]["biz_role_id"] == "frontend"


def test_get_shared_session_hides_session_setup_from_viewer(monkeypatch) -> None:
    engine = _FakeEngine(_session(shared=True))

    with _client(engine, monkeypatch, user_id="user-2") as client:
        response = client.get("/api/sessions/session-1")

    assert response.status_code == 200
    payload = response.json()
    assert payload["viewer_role"] == "viewer"
    assert payload["session_setup"] is None


def test_get_shared_session_exposes_hub_coordinate_without_private_setup(monkeypatch) -> None:
    engine = _FakeEngine(
        _session(
            shared=True,
            solution_id="blade/skill_editor",
            solution_ref=HubSolutionRef(org="blade", name="skill_editor"),
        )
    )
    engine.session_manager.read_session_setup_snapshot = lambda _session_id: {
        "solution_ref": {"source": "hub", "org": "blade", "name": "skill_editor"},
        "prompt_source": "/private/prompt.md",
    }

    with _client(engine, monkeypatch, user_id="user-2") as client:
        response = client.get("/api/sessions/session-1")

    assert response.status_code == 200
    payload = response.json()
    assert payload["solution_id"] == "blade/skill_editor"
    assert payload["solution_ref"] == {
        "source": "hub",
        "org": "blade",
        "name": "skill_editor",
    }
    assert payload["session_setup"] is None


def test_get_shared_session_filters_solution_roles_for_viewer(monkeypatch) -> None:
    engine = _FakeEngine(_session(shared=True))

    with _client(
        engine,
        monkeypatch,
        user_id="user-2",
        whitelist=lambda uid, solution_id: ["frontend"] if uid == "user-2" else None,
    ) as client:
        response = client.get("/api/sessions/session-1")

    assert response.status_code == 200
    assert response.json()["solution"]["roles"] == [
        {
            "id": "frontend",
            "name": "前端开发",
            "description": "",
            "version": "",
            "layout_type": "skill-editor",
            "initial_message": "前端开场",
        }
    ]


def test_get_template_session_keeps_solution_empty(monkeypatch) -> None:
    engine = _FakeEngine(
        _session(solution_id=None, solution_ref=None, template_id="vibe_coding")
    )

    with _client(engine, monkeypatch) as client:
        response = client.get("/api/sessions/session-1")

    assert response.status_code == 200
    payload = response.json()
    assert payload["solution_id"] is None
    assert payload["template_id"] == "vibe_coding"
    assert payload["solution"] is None


def test_get_plain_chat_session_keeps_solution_empty(monkeypatch) -> None:
    engine = _FakeEngine(_session(solution_id=None, template_id=None))

    with _client(engine, monkeypatch) as client:
        response = client.get("/api/sessions/session-1")

    assert response.status_code == 200
    payload = response.json()
    assert payload["solution_id"] is None
    assert payload["template_id"] is None
    assert payload["solution"] is None


def test_get_session_returns_none_solution_when_missing(monkeypatch) -> None:
    # 跟 P2-1 的新约定:草稿 test session / 冷启动的草稿不会出现在 registry,
    # session detail 走 get_session_solution 找不到时返回 None 而不是 422。
    # 422 会让前端详情页整个挂掉,这个 case 选择降级——详情页照样渲染,
    # 只是没有 solution 元信息。
    engine = _FakeEngine(_session(), missing_solution=True)

    with _client(engine, monkeypatch) as client:
        response = client.get("/api/sessions/session-1")

    assert response.status_code == 200
    assert response.json()["solution"] is None
