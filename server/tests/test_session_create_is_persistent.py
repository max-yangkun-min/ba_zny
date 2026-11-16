from __future__ import annotations

from types import SimpleNamespace
from pathlib import Path
from unittest.mock import AsyncMock

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from blade_agent.server import deps
from blade_agent.server.bridge import user_room
from blade_agent.server.routes import sessions


class DummyEngine:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []
        self.resources = object()
        self._workspace = Path("unused")

    def create_session(self, intent: str, **kwargs: object) -> str:
        self.calls.append({"intent": intent, **kwargs})
        return "session-1"

    async def ensure_user_home_async(self, user_id: str) -> None:
        del user_id


class DummyUserDB:
    def __init__(self, preferences: dict[str, str] | None = None) -> None:
        self.preferences = preferences or {}

    def get_preference(self, user_id: str, key: str) -> str | None:
        del user_id
        return self.preferences.get(key)

    def get_biz_role_whitelist(self, user_id: str, solution_id: str) -> None:
        return None


class DummySandboxPortPool:
    def allocate(self, session_id: str) -> None:
        del session_id

    def release(self, session_id: str) -> None:
        del session_id


class DummySocket:
    async def emit(self, event: str, payload: dict[str, str], *, room: str) -> None:
        del event, payload, room


def _client(
    engine: DummyEngine,
    monkeypatch: pytest.MonkeyPatch,
    user_db: DummyUserDB | None = None,
    socket: object | None = None,
) -> TestClient:
    monkeypatch.setattr(
        "blade_agent.host.resources.default_plugins.enable_default_plugins", AsyncMock(),
    )
    app = FastAPI()
    app.include_router(sessions.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "user-1"
    app.dependency_overrides[deps.get_current_auth] = lambda: SimpleNamespace(
        user_id="user-1", token="user-token"
    )
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions, "get_user_db", lambda: user_db or DummyUserDB())
    monkeypatch.setattr(sessions, "get_sandbox_port_pool", lambda: DummySandboxPortPool())
    monkeypatch.setattr(deps, "get_socketio_server", lambda: socket or DummySocket())
    return TestClient(app)


def test_create_session_hides_sandbox_lifecycle(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = DummyEngine()
    client = _client(engine, monkeypatch)

    response = client.post("/api/sessions", json={"intent": "hello"})

    assert response.status_code == 200
    assert response.json() == {"session_id": "session-1"}
    assert "is_persistent" not in engine.calls[0]


def test_create_session_broadcasts_to_all_user_clients(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    emitted: list[tuple[str, dict[str, str], str]] = []

    class FakeSocket:
        async def emit(self, event: str, payload: dict[str, str], *, room: str) -> None:
            emitted.append((event, payload, room))

    engine = DummyEngine()
    client = _client(engine, monkeypatch, socket=FakeSocket())

    response = client.post("/api/sessions", json={"intent": "hello"})

    assert response.status_code == 200
    assert emitted == [
        (
            "session:created",
            {"session_id": "session-1"},
            user_room("user-1"),
        )
    ]


def test_create_session_rejects_is_persistent(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = DummyEngine()
    client = _client(engine, monkeypatch)

    response = client.post("/api/sessions", json={"intent": "hello", "is_persistent": True})

    assert response.status_code == 422
    assert engine.calls == []


def test_create_session_accepts_enable_thinking(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = DummyEngine()
    client = _client(engine, monkeypatch)

    response = client.post("/api/sessions", json={"intent": "hello", "enable_thinking": False})

    assert response.status_code == 200
    assert response.json() == {"session_id": "session-1"}
    assert engine.calls[0]["enable_thinking"] is False


def test_create_session_ignores_removed_global_thinking_preference(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = DummyEngine()
    client = _client(engine, monkeypatch, DummyUserDB({"llm.enable_thinking": "false"}))

    response = client.post("/api/sessions", json={"intent": "hello"})

    assert response.status_code == 200
    assert engine.calls[0]["enable_thinking"] is None


def test_create_session_request_overrides_user_thinking_preference(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = DummyEngine()
    client = _client(engine, monkeypatch, DummyUserDB({"llm.enable_thinking": "false"}))

    response = client.post(
        "/api/sessions",
        json={"intent": "hello", "enable_thinking": True},
    )

    assert response.status_code == 200
    assert engine.calls[0]["enable_thinking"] is True
