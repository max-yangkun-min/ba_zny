from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient


from blade_agent.host.solutions import SolutionNotFound
from blade_agent.server import deps
from blade_agent.server import deps_license
from blade_agent.server.routes import sessions


class _FakeSolutionRegistry:
    def get(self, solution_id: str):
        raise SolutionNotFound(f"solution {solution_id!r} not found")

    def list_all(self):
        return []


class _FakeEngine:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []
        self.solution_registry = _FakeSolutionRegistry()

    def create_session(
        self,
        intent,
        *,
        user_id=None,
        model=None,
        solution_id=None,
        template_id=None,
        primary_skill_id=None,
        memory_enabled=None,
        **_kwargs,
    ):
        self.calls.append(
            {
                "intent": intent,
                "user_id": user_id,
                "model": model,
                "solution_id": solution_id,
                "template_id": template_id,
                "primary_skill_id": primary_skill_id,
                "memory_enabled": memory_enabled,
            }
        )
        if solution_id == "missing":
            raise SolutionNotFound("solution 'missing' not found")
        return "session-1"


class _FakeSandboxPortPool:
    def allocate(self, session_id: str) -> None:
        del session_id

    def release(self, session_id: str) -> None:
        del session_id


class _FakeUserDB:
    def get_preference(self, user_id: str, key: str) -> str | None:
        del user_id, key
        return None

    def get_biz_role_whitelist(self, user_id: str, solution_id: str) -> None:
        del user_id, solution_id
        return None


def _client(engine: _FakeEngine, monkeypatch) -> TestClient:
    app = FastAPI()
    app.include_router(sessions.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "user-1"
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions, "get_sandbox_port_pool", lambda: _FakeSandboxPortPool())
    monkeypatch.setattr(sessions, "get_user_db", lambda: _FakeUserDB())
    return TestClient(app)


def test_create_session_defaults_to_plain_chat(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={"intent": "demo"})

    assert response.status_code == 200
    assert response.json() == {"session_id": "session-1"}
    assert engine.calls == [
        {
            "intent": "demo",
            "user_id": "user-1",
            "model": None,
            "solution_id": None,
            "template_id": None,
            "primary_skill_id": None,
            "memory_enabled": True,
        }
    ]


def test_create_session_passes_model(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={"intent": "demo", "model": "qwen3"})

    assert response.status_code == 200
    assert engine.calls[0]["model"] == "qwen3"


def test_create_session_does_not_call_license_gate(monkeypatch) -> None:
    class FailingLicenseClient:
        def require_valid_license(self) -> None:
            raise AssertionError("session creation must not call license validation")

    engine = _FakeEngine()
    monkeypatch.setattr(deps_license, "get_license_client", lambda: FailingLicenseClient())

    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={"intent": "demo"})

    assert response.status_code == 200
    assert response.json() == {"session_id": "session-1"}


def test_create_session_rejects_model_outside_allowlist(monkeypatch) -> None:
    engine = _FakeEngine()
    monkeypatch.setenv("BLADE_ALLOWED_MODELS", "deepseek,kimi")

    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={"intent": "demo", "model": "claude-opus"})

    assert response.status_code == 400
    assert response.json() == {"detail": "Selected model is not allowed"}
    assert engine.calls == []


def test_create_session_accepts_template_path_without_solution(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={"template_id": "vibe_coding"})

    assert response.status_code == 200
    assert engine.calls[0]["solution_id"] is None
    assert str(engine.calls[0]["template_id"]) == "vibe_coding"


def test_create_session_rejects_solution_and_template(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions",
            json={"solution_id": "default", "template_id": "vibe_coding"},
        )

    assert response.status_code == 422
    assert engine.calls == []


def test_create_session_rejects_solution_and_primary_skill(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions",
            json={"solution_id": "default", "primary_skill_id": "demo/skill"},
        )

    assert response.status_code == 422
    assert engine.calls == []


def test_create_session_primary_skill_does_not_default_to_solution(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={"primary_skill_id": "demo/skill"})

    assert response.status_code == 200
    assert engine.calls == [
        {
            "intent": "",
            "user_id": "user-1",
            "model": None,
            "solution_id": None,
            "template_id": None,
            "primary_skill_id": "demo/skill",
            "memory_enabled": True,
        }
    ]


def test_create_session_maps_unknown_solution_to_4xx(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={"solution_id": "missing"})

    assert response.status_code == 422
    assert "missing" in response.json()["detail"]
