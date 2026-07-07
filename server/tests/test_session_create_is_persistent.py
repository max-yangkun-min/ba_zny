from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from blade_agent.server import deps
from blade_agent.server.routes import sessions


class DummyEngine:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []

    def create_session(self, intent: str, **kwargs: object) -> str:
        self.calls.append({"intent": intent, **kwargs})
        return "session-1"


class DummyUserDB:
    def get_preference(self, user_id: str, key: str) -> str | None:
        return None

    def get_biz_role_whitelist(self, user_id: str, solution_id: str) -> None:
        return None


class DummySandboxPortPool:
    def allocate(self, session_id: str) -> None:
        del session_id

    def release(self, session_id: str) -> None:
        del session_id


def _client(engine: DummyEngine, monkeypatch: pytest.MonkeyPatch) -> TestClient:
    app = FastAPI()
    app.include_router(sessions.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "user-1"
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions, "get_user_db", lambda: DummyUserDB())
    monkeypatch.setattr(sessions, "get_sandbox_port_pool", lambda: DummySandboxPortPool())
    return TestClient(app)


def test_create_session_defaults_to_temporary(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = DummyEngine()
    client = _client(engine, monkeypatch)

    response = client.post("/api/sessions", json={"intent": "hello"})

    assert response.status_code == 200
    assert response.json() == {"session_id": "session-1"}
    assert engine.calls[0]["is_persistent"] is False


def test_create_session_accepts_is_persistent(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = DummyEngine()
    client = _client(engine, monkeypatch)

    response = client.post("/api/sessions", json={"intent": "hello", "is_persistent": True})

    assert response.status_code == 200
    assert response.json() == {"session_id": "session-1"}
    assert engine.calls[0]["is_persistent"] is True
