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
    MAX_ACTIVE_SESSIONS_PER_USER,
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
        "display_name": None,
        "username": None,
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
        "display_name": None,
        "username": None,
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


def test_list_user_overrides_shows_rows_that_no_longer_parse(user_db: UserDB) -> None:
    """A broken row is not a rule, but it still holds the key.

    The picker excludes anyone holding the key, so dropping broken rows from this
    list would leave no way to clear them.
    """
    client, store = _client(user_db)
    store.save_limits(SessionConcurrencyLimits(max_active_sessions_per_user=16))
    store.save_user_limit("bob", 5)
    store.save_user_limit("alice", 2)
    user_db.set_preference(
        "broken", RUNTIME_SANDBOX_LIMITS_KEY, '{"max_active_sessions_per_user":0}'
    )

    assert client.get("/api/admin/sandbox-limits/users").json() == {
        "items": [
            {
                "user_id": "alice",
                "max_active_sessions_per_user": 2,
                "effective_max_active_sessions_per_user": 2,
                "display_name": None,
                "username": None,
            },
            {
                "user_id": "bob",
                "max_active_sessions_per_user": 5,
                "effective_max_active_sessions_per_user": 5,
                "display_name": None,
                "username": None,
            },
            {
                # Not a rule, so admission uses the platform value; still listed so
                # an administrator can clear it.
                "user_id": "broken",
                "max_active_sessions_per_user": None,
                "effective_max_active_sessions_per_user": 16,
                "display_name": None,
                "username": None,
            },
        ]
    }


def test_list_user_overrides_is_empty_without_rules(user_db: UserDB) -> None:
    client, store = _client(user_db)
    store.save_limits(SessionConcurrencyLimits(max_active_sessions_per_user=16))
    assert client.get("/api/admin/sandbox-limits/users").json() == {"items": []}


def test_non_admin_cannot_list_user_overrides(user_db: UserDB) -> None:
    client, _ = _client(user_db, "someone-else")
    assert client.get("/api/admin/sandbox-limits/users").status_code == 403


def test_user_directory_searches_every_account(user_db: UserDB) -> None:
    """The session console only knows users with a session on this node, so the
    directory must come from the account table or new users could never get a
    limit."""
    client, _ = _client(user_db)
    user_db.create_oauth_user("zhangsan", user_id="u1")
    user_db.create_oauth_user("lisi", user_id="u2")

    items = client.get("/api/admin/sandbox-limits/users/directory").json()["items"]
    assert {item["user_id"] for item in items} >= {"u1", "u2"}

    matched = client.get(
        "/api/admin/sandbox-limits/users/directory", params={"q": "zhang"}
    ).json()["items"]
    assert [item["user_id"] for item in matched] == ["u1"]

    assert (
        client.get(
            "/api/admin/sandbox-limits/users/directory", params={"q": "nobody"}
        ).json()["items"]
        == []
    )


def test_user_directory_is_not_shadowed_by_the_user_route(user_db: UserDB) -> None:
    """ "directory" must not be read as a user id."""
    client, _ = _client(user_db)
    response = client.get("/api/admin/sandbox-limits/users/directory")
    assert response.status_code == 200
    assert "items" in response.json()


def test_non_admin_cannot_search_the_directory(user_db: UserDB) -> None:
    client, _ = _client(user_db, "someone-else")
    assert client.get("/api/admin/sandbox-limits/users/directory").status_code == 403


def test_rules_resolve_names_for_every_listed_user(user_db: UserDB) -> None:
    """Names come from the rule ids themselves, so a rule never falls back to a
    raw id just because the user is outside some directory page."""
    client, store = _client(user_db)
    user_db.create_oauth_user("zhangsan", user_id="u1")
    user_db.create_oauth_user("lisi", user_id="u2")
    store.save_user_limit("u2", 4)
    store.save_user_limit("u1", 2)

    items = client.get("/api/admin/sandbox-limits/users").json()["items"]
    assert [
        (item["user_id"], item["display_name"], item["username"]) for item in items
    ] == [("u1", None, "zhangsan"), ("u2", None, "lisi")]


def test_directory_searches_by_name_or_account(user_db: UserDB) -> None:
    client, _ = _client(user_db)
    user_db.create_oauth_user("zhangsan", user_id="u1")
    user_db.create_oauth_user("lisi", user_id="u2")

    by_name = client.get(
        "/api/admin/sandbox-limits/users/directory", params={"q": "zhang"}
    ).json()["items"]
    assert [item["user_id"] for item in by_name] == ["u1"]

    # Matching is case-insensitive and works mid-string.
    assert [
        item["user_id"]
        for item in client.get(
            "/api/admin/sandbox-limits/users/directory", params={"q": "SAN"}
        ).json()["items"]
    ] == ["u1"]


def test_directory_limit_caps_the_query(user_db: UserDB) -> None:
    client, _ = _client(user_db)
    for index in range(6):
        user_db.create_oauth_user(f"user{index}", user_id=f"u{index}")
    items = client.get(
        "/api/admin/sandbox-limits/users/directory", params={"limit": 3}
    ).json()["items"]
    assert len(items) == 3


def test_directory_skips_users_that_already_have_a_rule(user_db: UserDB) -> None:
    """Exclusions must apply before the limit.

    Filtering a full page afterwards would report "no match" while eligible
    accounts still exist beyond it.
    """
    client, store = _client(user_db)
    for index in range(4):
        user_db.create_oauth_user(f"same{index}", user_id=f"u{index}")
    # The three newest accounts already have rules and share the search term.
    for index in (1, 2, 3):
        store.save_user_limit(f"u{index}", 5)

    items = client.get(
        "/api/admin/sandbox-limits/users/directory", params={"q": "same", "limit": 3}
    ).json()["items"]
    assert [item["user_id"] for item in items] == ["u0"]


def test_limits_above_the_runner_integer_range_are_rejected(user_db: UserDB) -> None:
    """The runner parses this value with a 32-bit integer.

    Accepting more would store and report an override that admission silently
    ignores.
    """
    client, store = _client(user_db)
    too_big = MAX_ACTIVE_SESSIONS_PER_USER + 1

    global_response = client.put(
        "/api/admin/sandbox-limits", json={"max_active_sessions_per_user": too_big}
    )
    assert global_response.status_code == 422
    user_response = client.put(
        "/api/admin/sandbox-limits/users/alice",
        json={"max_active_sessions_per_user": too_big},
    )
    assert user_response.status_code == 422
    assert store.load_user_limit("alice") is None

    # The boundary itself is accepted.
    assert (
        client.put(
            "/api/admin/sandbox-limits/users/alice",
            json={"max_active_sessions_per_user": MAX_ACTIVE_SESSIONS_PER_USER},
        ).status_code
        == 200
    )


def test_pre_existing_oversized_override_is_treated_as_invalid(user_db: UserDB) -> None:
    """Rows written before the bound existed must not be reported as active.

    The runner rejects them with a 32-bit parse, so admission already uses the
    platform value; the list has to agree and offer the clear action instead.
    """
    client, store = _client(user_db)
    store.save_limits(SessionConcurrencyLimits(max_active_sessions_per_user=16))
    user_db.set_preference(
        "legacy",
        RUNTIME_SANDBOX_LIMITS_KEY,
        json.dumps({"max_active_sessions_per_user": MAX_ACTIVE_SESSIONS_PER_USER + 1}),
    )

    assert store.load_user_limit("legacy") is None
    items = client.get("/api/admin/sandbox-limits/users").json()["items"]
    assert items == [
        {
            "user_id": "legacy",
            "max_active_sessions_per_user": None,
            "effective_max_active_sessions_per_user": 16,
            "display_name": None,
            "username": None,
        }
    ]


def test_directory_search_treats_like_metacharacters_literally(user_db: UserDB) -> None:
    """Account names contain ``_`` and ``%``; a search must not treat them as
    wildcards, or an unrelated account can crowd out the intended one."""
    client, _ = _client(user_db)
    user_db.create_oauth_user("alice_1", user_id="u1")
    user_db.create_oauth_user("alicex1", user_id="u2")
    user_db.create_oauth_user("50%off", user_id="u3")

    underscore = client.get(
        "/api/admin/sandbox-limits/users/directory", params={"q": "alice_1"}
    ).json()["items"]
    assert [item["user_id"] for item in underscore] == ["u1"]

    percent = client.get(
        "/api/admin/sandbox-limits/users/directory", params={"q": "50%off"}
    ).json()["items"]
    assert [item["user_id"] for item in percent] == ["u3"]


def test_directory_reports_when_a_page_is_cut_short(user_db: UserDB) -> None:
    """The picker has no cursor, so it must say when results were truncated.

    Silently returning a prefix would hide eligible accounts behind a limit the
    administrator cannot page past.
    """
    client, _ = _client(user_db)
    for index in range(4):
        user_db.create_oauth_user(f"same{index}", user_id=f"u{index}")

    page = client.get(
        "/api/admin/sandbox-limits/users/directory", params={"q": "same", "limit": 2}
    ).json()
    assert page["truncated"] is True
    assert len(page["items"]) == 2

    complete = client.get(
        "/api/admin/sandbox-limits/users/directory", params={"q": "same", "limit": 10}
    ).json()
    assert complete["truncated"] is False
    assert len(complete["items"]) == 4


def test_rules_keep_account_names_distinguishable(user_db: UserDB) -> None:
    """Two accounts can share a display name; the row must still say which one."""
    client, store = _client(user_db)
    first = user_db.create_oauth_user("zhangsan01", user_id="u1")
    second = user_db.create_oauth_user("zhangsan02", user_id="u2")
    for user, user_id in ((first, "u1"), (second, "u2")):
        client_put = client.put(
            f"/api/admin/sandbox-limits/users/{user_id}",
            json={"max_active_sessions_per_user": 3},
        )
        assert client_put.status_code == 200
    user_db.set_display_name("u1", "张三")
    user_db.set_display_name("u2", "张三")

    items = client.get("/api/admin/sandbox-limits/users").json()["items"]
    assert [(item["display_name"], item["username"]) for item in items] == [
        ("张三", "zhangsan01"),
        ("张三", "zhangsan02"),
    ]
