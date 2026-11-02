from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host import Engine
from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.sandbox import SessionConcurrencyLimits
from blade_agent.server import deps
from blade_agent.server.auth import PLATFORM_USER_ID, AuthenticatedUser, UserDB
from blade_agent.server.routes import admin_sandbox_limits
from blade_agent.server.runtime_sandbox_limits import (
    RUNTIME_SANDBOX_LIMITS_KEY,
    RuntimeSandboxLimitsStore,
)


class _FakeEngine(SimpleNamespace):
    def __init__(self) -> None:
        super().__init__(applied=[])

    def apply_session_concurrency_limits(
        self, limits: SessionConcurrencyLimits
    ) -> None:
        self.applied.append(limits)


def _client(
    user_db: UserDB, user_id: str = "admin"
) -> tuple[TestClient, RuntimeSandboxLimitsStore, _FakeEngine]:
    user_db.grant_admin("admin")
    store, engine = RuntimeSandboxLimitsStore(user_db), _FakeEngine()
    app = FastAPI()
    app.include_router(admin_sandbox_limits.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: AuthenticatedUser(
        user_id=user_id, username=user_id, avatar_url=None
    )
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_engine] = lambda: engine
    app.dependency_overrides[deps.get_runtime_sandbox_limits_store] = lambda: store
    return TestClient(app), store, engine


def test_only_concurrency_is_returned_and_applied_without_restart(
    user_db: UserDB,
) -> None:
    client, store, engine = _client(user_db)
    assert client.get("/api/admin/sandbox-limits").json() == {
        "max_active_sessions_per_user": 16
    }
    response = client.put(
        "/api/admin/sandbox-limits", json={"max_active_sessions_per_user": 3}
    )
    assert response.status_code == 200
    assert response.json() == {"max_active_sessions_per_user": 3}
    assert engine.applied == [SessionConcurrencyLimits(max_active_sessions_per_user=3)]
    assert store.load_limits().max_active_sessions_per_user == 3


@pytest.mark.parametrize(
    "field,value",
    [
        ("persistent_mem_limit", "8g"),
        ("persistent_storage_size", "8G"),
        ("temp_mem_limit", "768m"),
        ("temp_storage_size", "5G"),
        ("cpu_limit_max_cores", 4),
        ("pids_limit", 2048),
        ("io_limits", {"daemon_id": "node-a", "devices": []}),
    ],
)
def test_container_resource_writes_are_rejected_without_partial_save(
    user_db: UserDB, field: str, value: object
) -> None:
    client, store, engine = _client(user_db)
    store.save_limits(SessionConcurrencyLimits(max_active_sessions_per_user=2))
    before = user_db.get_preference(PLATFORM_USER_ID, RUNTIME_SANDBOX_LIMITS_KEY)
    response = client.put(
        "/api/admin/sandbox-limits",
        json={"max_active_sessions_per_user": 3, field: value},
    )
    assert response.status_code == 422
    assert "BSS" in response.text
    assert (
        user_db.get_preference(PLATFORM_USER_ID, RUNTIME_SANDBOX_LIMITS_KEY) == before
    )
    assert engine.applied == []


def test_retired_container_values_do_not_reset_concurrency_or_appear_active(
    user_db: UserDB,
) -> None:
    previous = {
        "max_active_sessions_per_user": 3,
        "persistent_mem_limit": "bad legacy value",
        "cpu_limit_max_cores": 0,
        "io_limits": {"old": "policy"},
    }
    user_db.set_preference(
        PLATFORM_USER_ID, RUNTIME_SANDBOX_LIMITS_KEY, json.dumps(previous)
    )
    client, store, engine = _client(user_db)
    assert store.load_limits() == SessionConcurrencyLimits(
        max_active_sessions_per_user=3
    )
    assert client.get("/api/admin/sandbox-limits").json() == {
        "max_active_sessions_per_user": 3
    }
    response = client.put(
        "/api/admin/sandbox-limits", json={"max_active_sessions_per_user": 4}
    )
    assert response.status_code == 200
    assert json.loads(
        user_db.get_preference(PLATFORM_USER_ID, RUNTIME_SANDBOX_LIMITS_KEY)
    ) == {**previous, "max_active_sessions_per_user": 4}
    assert vars(engine.applied[-1]) == {"max_active_sessions_per_user": 4}


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"max_active_sessions_per_user": 0},
        {"max_active_sessions_per_user": -1},
        {"max_active_sessions_per_user": True},
        {"max_active_sessions_per_user": 1.5},
        {"max_active_sessions_per_user": "3"},
        {"max_active_sessions_per_user": 3, "unknown_setting": True},
    ],
)
def test_invalid_concurrency_does_not_change_settings(
    user_db: UserDB, body: dict[str, object]
) -> None:
    client, store, engine = _client(user_db)
    response = client.put("/api/admin/sandbox-limits", json=body)
    assert response.status_code == 422
    assert store.load_limits() == SessionConcurrencyLimits()
    assert engine.applied == []


def test_non_admin_cannot_read_or_write(user_db: UserDB) -> None:
    client, _, engine = _client(user_db, "someone-else")
    assert client.get("/api/admin/sandbox-limits").status_code == 403
    assert (
        client.put(
            "/api/admin/sandbox-limits", json={"max_active_sessions_per_user": 3}
        ).status_code
        == 403
    )
    assert engine.applied == []


def test_model_config_does_not_reset_session_concurrency() -> None:
    engine = SimpleNamespace(
        _config=EngineConfig(), _session_concurrency_limits=SessionConcurrencyLimits()
    )
    Engine.apply_session_concurrency_limits(
        engine, SessionConcurrencyLimits(max_active_sessions_per_user=3)
    )
    engine._config = EngineConfig()
    assert (
        Engine.session_concurrency_limits.fget(engine).max_active_sessions_per_user == 3
    )


@pytest.mark.parametrize(
    "raw",
    [
        "{ not json",
        "[]",
        '{"max_active_sessions_per_user":true}',
        '{"max_active_sessions_per_user":0}',
    ],
)
def test_corrupted_saved_concurrency_falls_back(user_db: UserDB, raw: str) -> None:
    user_db.set_preference(PLATFORM_USER_ID, RUNTIME_SANDBOX_LIMITS_KEY, raw)
    assert (
        RuntimeSandboxLimitsStore(user_db).load_limits() == SessionConcurrencyLimits()
    )
