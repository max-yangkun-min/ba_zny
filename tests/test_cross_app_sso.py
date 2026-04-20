"""跨应用 SSO 场景下本地用户自动补建的并发、冲突保护，以及 register cookie 发放。"""

from __future__ import annotations

import logging
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path

import jwt
import pytest
from fastapi.testclient import TestClient

import blade_agent.server.auth as auth_module
from blade_agent.server.auth import User, UserDB, create_token, ensure_local_user_by_id
from blade_agent.server.auth_cookies import TOKEN_COOKIE_NAME

# user_db / app / client fixtures 定义在 tests/conftest.py，pytest 自动注入。


def test_ensure_local_user_by_id_handles_concurrent_create_race(tmp_path: Path) -> None:
    user_db = UserDB(tmp_path / "race.db")
    original_get_by_id = user_db.get_by_id
    barrier = threading.Barrier(2)
    errors: list[BaseException] = []
    created: list[User | None] = []

    def synchronized_get_by_id(user_id: str) -> User | None:
        user = original_get_by_id(user_id)
        if user is None:
            barrier.wait()
        return user

    user_db.get_by_id = synchronized_get_by_id  # type: ignore[method-assign]

    def worker() -> None:
        try:
            created.append(
                ensure_local_user_by_id(
                    user_db,
                    "race-user-id",
                    "race-username",
                    "https://example.com/race.png",
                )
            )
        except BaseException as exc:  # pragma: no cover - failure collection path
            errors.append(exc)

    threads = [threading.Thread(target=worker), threading.Thread(target=worker)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    persisted = user_db.get_by_id("race-user-id")

    assert errors == []
    assert persisted is not None
    assert len(created) == 2
    assert all(user is not None for user in created)
    assert {user.id for user in created if user is not None} == {"race-user-id"}
    assert persisted.username == "race-username"


def test_ensure_local_user_by_id_returns_none_when_username_taken_by_other_user(
    user_db: UserDB,
    caplog: pytest.LogCaptureFixture,
) -> None:
    user_db.create_oauth_user("occupied-user", user_id="existing-user-id")

    with caplog.at_level(logging.WARNING):
        user = ensure_local_user_by_id(
            user_db,
            "missing-user-id",
            "occupied-user",
            "https://example.com/conflict.png",
        )

    assert user is None
    assert user_db.get_by_id("missing-user-id") is None
    assert "local user auto-provision conflict" in caplog.text
    assert "missing-user-id" in caplog.text
    assert "occupied-user" in caplog.text


def test_me_returns_401_when_local_user_auto_provision_conflicts(
    user_db: UserDB,
    client: TestClient,
) -> None:
    user_db.create_oauth_user("occupied-user", user_id="existing-user-id")
    token = create_token(
        User(
            id="missing-user-id",
            username="occupied-user",
            avatar_url=None,
            created_at=datetime.now(timezone.utc),
        )
    )

    response = client.get(
        "/api/auth/me",
        headers={"Authorization": f"Bearer {token}"},
    )

    assert response.status_code == 401
    assert response.json() == {"detail": "Invalid auth token"}


def test_register_sets_auth_cookie(client: TestClient) -> None:
    response = client.post(
        "/api/auth/register",
        json={"username": "alice", "password": "secret"},
    )

    assert response.status_code == 200
    assert response.cookies.get(TOKEN_COOKIE_NAME)
    set_cookie = response.headers.get("set-cookie", "")
    assert f"{TOKEN_COOKIE_NAME}=" in set_cookie


def test_resolve_authenticated_user_preserves_provider_context_after_lazy_local_create(
    user_db: UserDB,
) -> None:
    token = jwt.encode(
        {
            "sub": "cross-app-casdoor-user-1",
            "username": "cross-app-casdoor-alice",
            "type": "provider",
            "provider": "casdoor",
            "provider_token": "casdoor-access-token-lazy-create",
            "exp": datetime.now(timezone.utc) + timedelta(hours=1),
        },
        auth_module.JWT_SECRET,
        algorithm=auth_module.JWT_ALGORITHM,
    )

    auth_user = auth_module.resolve_authenticated_user(token, user_db)

    assert auth_user is not None
    assert auth_user.user_id == "cross-app-casdoor-user-1"
    assert auth_user.username == "cross-app-casdoor-alice"
    assert auth_user.auth_type == "casdoor"
    assert auth_user.token == "casdoor-access-token-lazy-create"

    created_user = user_db.get_by_id("cross-app-casdoor-user-1")
    assert created_user is not None
    assert created_user.username == "cross-app-casdoor-alice"
