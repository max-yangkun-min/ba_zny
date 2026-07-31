from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient


from blade_agent.host.solutions import SolutionNotFound
from blade_agent.server import deps
from blade_agent.server import deps_license
from blade_agent.server.routes import sessions


class _FakeSolutionRegistry:
    def get(self, solution_id: str):
        if solution_id == "general_chat":
            return SimpleNamespace(
                id="general_chat",
                roles=(SimpleNamespace(id="default"),),
            )
        raise SolutionNotFound(f"solution {solution_id!r} not found")

    def list_all(self):
        return []


class _FakeEngine:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []
        self.create_kwargs: list[dict[str, object]] = []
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
        **kwargs,
    ):
        self.create_kwargs.append(dict(kwargs))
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
        created_session_id = str(kwargs.get("session_id") or "session-1")
        pre_workspace_hook = kwargs.get("pre_workspace_hook")
        if pre_workspace_hook is not None:
            pre_workspace_hook(created_session_id, Path("workspace/session-1"))
        pre_init_hook = kwargs.get("pre_init_hook")
        if pre_init_hook is not None:
            pre_init_hook(created_session_id, Path("workspace/session-1"))
        return created_session_id


class _FakeSandboxPortPool:
    def __init__(self) -> None:
        self.ensured_user_ids: list[str] = []

    def ensure_user_block(self, user_id: str) -> None:
        self.ensured_user_ids.append(user_id)


class _FakeUserDB:
    def get_preference(self, user_id: str, key: str) -> str | None:
        del user_id, key
        return None

    def get_biz_role_whitelist(self, user_id: str, solution_id: str) -> None:
        del user_id, solution_id
        return None


def _client(
    engine: _FakeEngine,
    monkeypatch,
    *,
    port_pool: _FakeSandboxPortPool | None = None,
) -> TestClient:
    app = FastAPI()
    app.include_router(sessions.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "user-1"
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions,
        "get_sandbox_port_pool",
        lambda: port_pool or _FakeSandboxPortPool(),
    )
    monkeypatch.setattr(sessions, "get_user_db", lambda: _FakeUserDB())
    monkeypatch.setattr(
        sessions, "validate_model_selection", lambda model, user_id=None: model.strip()
    )
    return TestClient(app)


def test_create_session_delegates_unspecified_top_level_to_engine(monkeypatch) -> None:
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


def test_create_daemon_session_persists_native_workspace(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _FakeEngine()
    bindings: list[dict[str, object]] = []
    daemon_instance = SimpleNamespace(user_id="user-1", label="桌面", os="windows")
    materialized: list[tuple[str, str]] = []

    class _DaemonRegistry:
        @staticmethod
        def is_online(_daemon_id: str) -> bool:
            return True

        @staticmethod
        async def send_request(
            _daemon_id: str,
            method: str,
            params: dict[str, str],
            timeout: int,
        ) -> dict[str, object]:
            assert method == "init_session"
            assert params == {"session_id": "session-1"}
            assert timeout == 10
            return {
                "ok": True,
                "result": {"workspace_path": r"C:\Users\alice\Blade\session-1"},
            }

    monkeypatch.setattr(
        sessions,
        "get_daemon_store",
        lambda: SimpleNamespace(get_instance=lambda _daemon_id: daemon_instance),
    )
    monkeypatch.setattr(sessions, "get_daemon_registry", _DaemonRegistry)
    monkeypatch.setattr(
        sessions,
        "get_session_runtime_index",
        lambda: SimpleNamespace(bind=lambda **kwargs: bindings.append(kwargs)),
    )
    monkeypatch.setattr(sessions, "short_session_id", lambda: "session-1")

    async def fake_materialize(
        _engine,
        session_id: str,
        runtime,
    ) -> None:
        materialized.append((session_id, runtime.home_path))

    monkeypatch.setattr(
        sessions,
        "materialize_daemon_session_assets",
        fake_materialize,
    )

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions",
            json={
                "intent": "桌面任务",
                "runtime_type": "daemon",
                "daemon_id": "desktop-a",
            },
        )

    assert response.status_code == 200
    assert engine.create_kwargs[-1]["session_id"] == "session-1"
    assert (
        engine.create_kwargs[-1]["workspace_path"]
        == r"C:\Users\alice\Blade\session-1"
    )
    assert engine.create_kwargs[-1]["materialize_workspace"] is False
    assert engine.create_kwargs[-1]["defer_solution_init"] is True
    assert materialized == [("session-1", r"C:\Users\alice")]
    assert bindings == [
        {
            "session_id": "session-1",
            "runtime_type": "daemon",
            "daemon_id": "desktop-a",
            "blade_home": r"C:\Users\alice\Blade\session-1",
        }
    ]


def test_create_session_ensures_user_port_block(monkeypatch) -> None:
    engine = _FakeEngine()
    port_pool = _FakeSandboxPortPool()

    with _client(engine, monkeypatch, port_pool=port_pool) as client:
        response = client.post("/api/sessions", json={"intent": "demo"})

    assert response.status_code == 200
    assert port_pool.ensured_user_ids == ["user-1"]


def test_create_session_passes_model(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions", json={"intent": "demo", "model": "qwen3"}
        )

    assert response.status_code == 200
    assert engine.calls[0]["model"] == "qwen3"


def test_create_session_does_not_call_license_gate(monkeypatch) -> None:
    class FailingLicenseClient:
        def require_valid_license(self) -> None:
            raise AssertionError("session creation must not call license validation")

    engine = _FakeEngine()
    monkeypatch.setattr(
        deps_license, "get_license_client", lambda: FailingLicenseClient()
    )

    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={"intent": "demo"})

    assert response.status_code == 200
    assert response.json() == {"session_id": "session-1"}


def test_create_session_does_not_apply_legacy_model_allowlist(monkeypatch) -> None:
    engine = _FakeEngine()
    monkeypatch.setenv("BLADE_ALLOWED_MODELS", "deepseek,kimi")

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions", json={"intent": "demo", "model": "claude-opus"}
        )

    assert response.status_code == 200
    assert engine.calls[0]["model"] == "claude-opus"


def test_create_session_rejects_model_outside_effective_catalog(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        monkeypatch.setattr(
            sessions,
            "validate_model_selection",
            lambda _model, _user_id=None: (_ for _ in ()).throw(ValueError("模型当前不可用")),
        )
        response = client.post(
            "/api/sessions", json={"intent": "demo", "model": "unknown"}
        )

    assert response.status_code == 422
    assert engine.calls == []


def test_create_session_rejects_solution_and_template(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions",
            json={"solution_id": "default", "template_id": "vibe_coding"},
        )

    assert response.status_code == 422
    assert engine.calls == []


def test_create_session_accepts_general_chat_alias_and_primary_skill(
    monkeypatch,
) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions",
            json={"solution_id": "default", "primary_skill_id": "demo/skill"},
        )

    assert response.status_code == 200
    assert engine.calls[0]["solution_id"] == "general_chat"
    assert engine.calls[0]["primary_skill_id"] == "demo/skill"


def test_create_session_primary_skill_delegates_default_solution_to_engine(
    monkeypatch,
) -> None:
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
