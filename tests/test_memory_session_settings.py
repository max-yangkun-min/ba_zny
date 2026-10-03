from __future__ import annotations

import pytest

from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from tests.test_memory_service import FakeMem0Client


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    return TestClient(
        create_app(
            workspace=workspace,
            skills_path=skills,
            memory_client=FakeMem0Client(),
        )
    )


def _auth(user_id: str = "u1") -> dict[str, str]:
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def test_user_memory_preference_controls_new_session_default(tmp_path: Path) -> None:
    client = _client(tmp_path)
    get_user_db().set_preference("u1", "memory.enabled", "false")

    response = client.post("/api/sessions", json={"intent": "test"}, headers=_auth())

    assert response.status_code == 200
    session = get_engine().get_session(response.json()["session_id"])
    assert session is not None
    assert session.memory_enabled is False


def test_create_session_can_override_user_memory_preference(tmp_path: Path) -> None:
    client = _client(tmp_path)
    get_user_db().set_preference("u1", "memory.enabled", "false")

    response = client.post(
        "/api/sessions",
        json={"intent": "test", "memory_enabled": True},
        headers=_auth(),
    )

    assert response.status_code == 200
    session = get_engine().get_session(response.json()["session_id"])
    assert session is not None
    assert session.memory_enabled is True


def test_session_memory_toggle_updates_session(tmp_path: Path) -> None:
    client = _client(tmp_path)
    created = client.post("/api/sessions", json={"intent": "test"}, headers=_auth())
    session_id = created.json()["session_id"]

    response = client.patch(
        f"/api/sessions/{session_id}/memory",
        json={"memory_enabled": False},
        headers=_auth(),
    )

    assert response.status_code == 200
    assert response.json() == {"memory_enabled": False}
    session = get_engine().get_session(session_id)
    assert session is not None
    assert session.memory_enabled is False
