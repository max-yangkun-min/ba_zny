"""Pin the Python contract that the Go handlers must reproduce.

The Go side asserts these exact responses in
``ba/internal/server/user_settings_test.go``. Keeping both sides pinned to the
same literals is what makes the migration checkable: if either implementation
drifts, its own suite fails, and the two files name each other so the next
change is made in both places.

Scope matches the migration slice — user preferences and environment buckets.
The sandbox lifecycle routes in ``user_preferences.py`` stay on Python.
"""

from __future__ import annotations

import sqlalchemy as sa
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.auth import UserDB
from blade_agent.server.db_models import UserEnvBucket
from blade_agent.server.routes import user_env, user_preferences

USER_ID = "user-1"


def _client(user_db: UserDB) -> TestClient:
    app = FastAPI()
    app.include_router(user_preferences.router)
    app.include_router(user_env.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: USER_ID
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    return TestClient(app)


def test_missing_preference_is_json_null(user_db: UserDB) -> None:
    with _client(user_db) as client:
        response = client.get("/api/user/preferences/absent")
    assert response.status_code == 200
    # Distinct from "" — the Go handler uses a pointer for this reason.
    assert response.json() == {"value": None}


def test_stored_empty_preference_is_not_null(user_db: UserDB) -> None:
    with _client(user_db) as client:
        client.put("/api/user/preferences/empty", json={"value": ""})
        response = client.get("/api/user/preferences/empty")
    assert response.json() == {"value": ""}


def test_persistent_default_normalizes_both_directions(user_db: UserDB) -> None:
    with _client(user_db) as client:
        assert client.get(
            "/api/users/me/preferences/sandbox.persistent_default"
        ).json() == {"value": "false"}

        for sent, want in [
            ("true", "true"),
            ("false", "false"),
            ("1", "false"),
            ("True", "false"),
            ("", "false"),
        ]:
            written = client.put(
                "/api/users/me/preferences/sandbox.persistent_default",
                json={"value": sent},
            )
            assert written.json() == {"value": want}, sent
            read = client.get("/api/users/me/preferences/sandbox.persistent_default")
            assert read.json() == {"value": want}, sent

        # A legacy row written before the normalization reads as false.
        user_db.set_preference(USER_ID, "sandbox.persistent_default", "1")
        assert client.get(
            "/api/users/me/preferences/sandbox.persistent_default"
        ).json() == {"value": "false"}


def test_env_bucket_responses(user_db: UserDB) -> None:
    with _client(user_db) as client:
        assert client.get("/api/user/env-buckets").json() == []
        assert client.get("/api/user/env-buckets/global").json() == {
            "bucket": "global",
            "env": {},
        }

        written = client.put("/api/user/env-buckets/global", json={"env": {"TOKEN": "abc"}})
        assert written.status_code == 200
        assert written.json() == {"bucket": "global", "env": {"TOKEN": "abc"}}

        # A bucket name may contain a slash; the route uses a path converter.
        nested = client.put("/api/user/env-buckets/org/skill", json={"env": {"A": "1"}})
        assert nested.json() == {"bucket": "org/skill", "env": {"A": "1"}}

        listed = client.get("/api/user/env-buckets").json()
        assert [item["bucket"] for item in listed] == ["global", "org/skill"]

        removed = client.delete("/api/user/env-buckets/global")
        assert removed.json() == {"bucket": "global", "status": "deleted"}


def test_unusable_env_json_degrades_instead_of_failing(user_db: UserDB) -> None:
    user_db.set_env_bucket(USER_ID, "global", {"A": "1"})
    user_db.set_env_bucket(USER_ID, "broken", {})
    with user_db._session() as session:  # noqa: SLF001 - corrupt a row on purpose
        session.execute(
            sa.update(UserEnvBucket)
            .where(UserEnvBucket.user_id == USER_ID, UserEnvBucket.bucket == "broken")
            .values(env_json="{not json")
        )
        session.commit()

    with _client(user_db) as client:
        # A single read degrades to an empty map ...
        assert client.get("/api/user/env-buckets/broken").json() == {
            "bucket": "broken",
            "env": {},
        }
        # ... while the listing drops the row entirely.
        listed = client.get("/api/user/env-buckets").json()
    assert [item["bucket"] for item in listed] == ["global"]


def test_env_validation_messages(user_db: UserDB) -> None:
    with _client(user_db) as client:
        cases = [
            ({f"K{index}": "v" for index in range(101)}, "env 条目数不能超过 100"),
            ({"A" * 129: "v"}, "环境变量名超过 128 字符上限"),
            (
                {"A-B": "v"},
                "非法环境变量名: 'A-B'（须以字母或下划线开头，仅含字母、数字、下划线）",
            ),
            (
                {"1A": "v"},
                "非法环境变量名: '1A'（须以字母或下划线开头，仅含字母、数字、下划线）",
            ),
            ({"A": "x" * 8193}, "环境变量 A 的值超过 8192 字符上限"),
            ({"A": "a\x00b"}, "环境变量 A 的值不能包含 NUL 字节"),
        ]
        for env, want in cases:
            response = client.put("/api/user/env-buckets/global", json={"env": env})
            assert response.status_code == 422, want
            # A string detail, not Pydantic's list: the Go handler matches this.
            assert response.json()["detail"] == want

        assert client.get("/api/user/env-buckets").json() == []


def test_env_limits_count_code_points(user_db: UserDB) -> None:
    with _client(user_db) as client:
        accepted = client.put(
            "/api/user/env-buckets/global", json={"env": {"A": "中" * 8192}}
        )
        assert accepted.status_code == 200
        rejected = client.put(
            "/api/user/env-buckets/global", json={"env": {"A": "中" * 8193}}
        )
        assert rejected.status_code == 422


def test_env_validation_reports_the_first_offender_in_request_order(
    user_db: UserDB,
) -> None:
    with _client(user_db) as client:
        response = client.put(
            "/api/user/env-buckets/global",
            json={"env": {"first-bad": "v", "second-bad": "v"}},
        )
    assert "'first-bad'" in response.json()["detail"]
