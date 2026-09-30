from __future__ import annotations

import pytest

from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_user_db


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


def _ensure_user(user_id: str = "u1") -> None:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, f"user-{user_id}")


def _auth(user_id: str = "u1") -> dict[str, str]:
    _ensure_user(user_id)
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def test_project_favorite_is_persisted_and_listed(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    project = get_agent_board_store().create(
        user_id="u1",
        name="客户拜访管理系统",
        description="",
        workspace_path="/root/customer-visit",
        create_mode="local",
    )

    list_before = client.get("/api/agent-board/projects", headers=_auth())
    assert list_before.status_code == 200
    assert list_before.json()[0]["is_favorite"] is False

    favorite_response = client.put(
        f"/api/agent-board/projects/{project.id}/favorite",
        headers=_auth(),
    )
    assert favorite_response.status_code == 200
    assert favorite_response.json()["is_favorite"] is True

    list_after = client.get("/api/agent-board/projects", headers=_auth())
    assert list_after.status_code == 200
    assert list_after.json()[0]["is_favorite"] is True

    favorites = client.get("/api/agent-board/projects/favorites", headers=_auth())
    assert favorites.status_code == 200
    assert [item["id"] for item in favorites.json()] == [project.id]

    unfavorite_response = client.delete(
        f"/api/agent-board/projects/{project.id}/favorite",
        headers=_auth(),
    )
    assert unfavorite_response.status_code == 200
    assert unfavorite_response.json()["is_favorite"] is False

    favorites_after = client.get("/api/agent-board/projects/favorites", headers=_auth())
    assert favorites_after.status_code == 200
    assert favorites_after.json() == []


def test_project_favorite_is_user_scoped(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    project = get_agent_board_store().create(
        user_id="u1",
        name="只属于 u1 的项目",
        description="",
        workspace_path="/root/private-project",
        create_mode="local",
    )

    response = client.put(
        f"/api/agent-board/projects/{project.id}/favorite",
        headers=_auth("u2"),
    )

    assert response.status_code == 404
    stored = get_agent_board_store().get_for_user(project.id, "u1")
    assert stored is not None
    assert stored.is_favorite is False
