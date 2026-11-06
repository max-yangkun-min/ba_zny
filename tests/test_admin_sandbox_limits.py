from __future__ import annotations

import json
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host.sandbox import SessionConcurrencyLimits
from blade_agent.server import deps
from blade_agent.server.auth import PLATFORM_USER_ID, AuthenticatedUser, UserDB
from blade_agent.server.routes import admin_sandbox_limits
from blade_agent.server.runtime_sandbox_limits import (
    RUNTIME_SANDBOX_LIMITS_KEY,
    RuntimeSandboxLimitsStore,
    SandboxLimitsError,
)


def _client(
    user_db: UserDB, user_id: str = "admin"
) -> tuple[TestClient, RuntimeSandboxLimitsStore]:
    user_db.grant_admin("admin")
    store = RuntimeSandboxLimitsStore(user_db)
    app = FastAPI()
    app.include_router(admin_sandbox_limits.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: AuthenticatedUser(
        user_id=user_id, username=user_id, avatar_url=None
    )
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_runtime_sandbox_limits_store] = lambda: store
    return TestClient(app), store


def test_only_concurrency_is_returned_and_saved(user_db: UserDB) -> None:
    client, store = _client(user_db)
    assert client.get("/api/admin/sandbox-limits").json() == {
        "max_active_sessions_per_user": 16
    }
    response = client.put(
        "/api/admin/sandbox-limits", json={"max_active_sessions_per_user": 3}
    )
    assert response.status_code == 200
    assert response.json() == {"max_active_sessions_per_user": 3}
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
    client, store = _client(user_db)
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
    client, store = _client(user_db)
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
    client, store = _client(user_db)
    response = client.put("/api/admin/sandbox-limits", json=body)
    assert response.status_code == 422
    assert store.load_limits() == SessionConcurrencyLimits()


def test_non_admin_cannot_read_or_write(user_db: UserDB) -> None:
    client, _ = _client(user_db, "someone-else")
    assert client.get("/api/admin/sandbox-limits").status_code == 403
    assert (
        client.put(
            "/api/admin/sandbox-limits", json={"max_active_sessions_per_user": 3}
        ).status_code
        == 403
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


def test_user_override_takes_precedence_over_platform_value(user_db: UserDB) -> None:
    client, store = _client(user_db)
    store.save_limits(SessionConcurrencyLimits(max_active_sessions_per_user=16))

    assert client.get("/api/admin/sandbox-limits/users/alice").json() == {
        "user_id": "alice",
        "max_active_sessions_per_user": None,
        "effective_max_active_sessions_per_user": 16,
    }
    response = client.put(
        "/api/admin/sandbox-limits/users/alice",
        json={"max_active_sessions_per_user": 3},
    )
    assert response.status_code == 200
    assert response.json() == {
        "user_id": "alice",
        "max_active_sessions_per_user": 3,
        "effective_max_active_sessions_per_user": 3,
    }
    # Another user keeps the platform value.
    assert (
        client.get("/api/admin/sandbox-limits/users/bob").json()[
            "effective_max_active_sessions_per_user"
        ]
        == 16
    )


def test_clearing_user_override_falls_back_to_platform(user_db: UserDB) -> None:
    client, store = _client(user_db)
    store.save_limits(SessionConcurrencyLimits(max_active_sessions_per_user=12))
    client.put(
        "/api/admin/sandbox-limits/users/alice",
        json={"max_active_sessions_per_user": 2},
    )

    response = client.put(
        "/api/admin/sandbox-limits/users/alice",
        json={"max_active_sessions_per_user": None},
    )
    assert response.status_code == 200
    assert response.json()["max_active_sessions_per_user"] is None
    assert response.json()["effective_max_active_sessions_per_user"] == 12
    assert store.load_user_limit("alice") is None
    assert user_db.get_preference("alice", RUNTIME_SANDBOX_LIMITS_KEY) is None


def test_user_override_row_holds_only_the_session_limit(user_db: UserDB) -> None:
    client, _ = _client(user_db)
    client.put(
        "/api/admin/sandbox-limits/users/alice",
        json={"max_active_sessions_per_user": 5},
    )
    assert json.loads(user_db.get_preference("alice", RUNTIME_SANDBOX_LIMITS_KEY)) == {
        "max_active_sessions_per_user": 5
    }


@pytest.mark.parametrize(
    "body",
    [
        {"max_active_sessions_per_user": 0},
        {"max_active_sessions_per_user": -1},
        {"max_active_sessions_per_user": True},
        {"max_active_sessions_per_user": 1.5},
        {"max_active_sessions_per_user": "3"},
        {"max_active_sessions_per_user": 3, "unknown_setting": True},
    ],
)
def test_invalid_user_override_is_rejected(
    user_db: UserDB, body: dict[str, object]
) -> None:
    client, store = _client(user_db)
    response = client.put("/api/admin/sandbox-limits/users/alice", json=body)
    assert response.status_code == 422
    assert store.load_user_limit("alice") is None


def test_non_admin_cannot_read_or_write_user_override(user_db: UserDB) -> None:
    client, store = _client(user_db, "someone-else")
    assert client.get("/api/admin/sandbox-limits/users/alice").status_code == 403
    assert (
        client.put(
            "/api/admin/sandbox-limits/users/alice",
            json={"max_active_sessions_per_user": 2},
        ).status_code
        == 403
    )
    assert store.load_user_limit("alice") is None


def test_corrupted_user_override_falls_back(user_db: UserDB) -> None:
    user_db.set_preference(
        "alice", RUNTIME_SANDBOX_LIMITS_KEY, '{"max_active_sessions_per_user":0}'
    )
    assert RuntimeSandboxLimitsStore(user_db).load_user_limit("alice") is None
    user_db.set_preference("alice", RUNTIME_SANDBOX_LIMITS_KEY, "[]")
    assert RuntimeSandboxLimitsStore(user_db).load_user_limit("alice") is None


def test_saved_user_override_shape_matches_the_runner_parser(user_db: UserDB) -> None:
    """The Go runner reads this row directly; it must stay a plain JSON object
    holding one integer, with no retired container fields reintroduced."""
    store = RuntimeSandboxLimitsStore(user_db)
    store.save_user_limit("alice", 7)
    raw = user_db.get_preference("alice", RUNTIME_SANDBOX_LIMITS_KEY)
    assert raw is not None
    assert json.loads(raw) == {"max_active_sessions_per_user": 7}
    assert store.load_user_limit("alice") == 7


def test_reserved_platform_id_is_not_accepted_as_a_user(
    user_db: UserDB,
) -> None:
    """The platform row shares the preference key, so a per-user write there
    would replace the global setting and drop its retired fields."""
    client, store = _client(user_db)
    previous = {"max_active_sessions_per_user": 9, "cpu_limit_max_cores": 4}
    user_db.set_preference(
        PLATFORM_USER_ID, RUNTIME_SANDBOX_LIMITS_KEY, json.dumps(previous)
    )

    assert (
        client.get(f"/api/admin/sandbox-limits/users/{PLATFORM_USER_ID}").status_code
        == 400
    )
    response = client.put(
        f"/api/admin/sandbox-limits/users/{PLATFORM_USER_ID}",
        json={"max_active_sessions_per_user": 2},
    )
    assert response.status_code == 400
    response = client.put(
        f"/api/admin/sandbox-limits/users/{PLATFORM_USER_ID}",
        json={"max_active_sessions_per_user": None},
    )
    assert response.status_code == 400

    # The global setting and its retired fields are untouched.
    assert (
        json.loads(user_db.get_preference(PLATFORM_USER_ID, RUNTIME_SANDBOX_LIMITS_KEY))
        == previous
    )


def test_store_rejects_platform_id_directly(user_db: UserDB) -> None:
    store = RuntimeSandboxLimitsStore(user_db)
    with pytest.raises(SandboxLimitsError):
        store.save_user_limit(PLATFORM_USER_ID, 3)
    assert store.load_user_limit(PLATFORM_USER_ID) is None
