from __future__ import annotations

import pytest

from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace)
    return TestClient(app)


def _auth(user_id: str = "u1") -> dict[str, str]:
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def test_session_memory_toggle_updates_session(tmp_path: Path) -> None:
    client = _client(tmp_path)
    session_id = get_engine().create_session(user_id="u1", memory_enabled=True)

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
