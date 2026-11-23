from __future__ import annotations

import pytest

from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.host.agent_board.models import AgentBoardTaskStatus
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_user_db


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _ensure_user(user_id: str = "u1", username: str | None = None) -> None:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, username or f"user-{user_id}")


def _auth(user_id: str = "u1") -> dict[str, str]:
    _ensure_user(user_id)
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace)
    return TestClient(app)


def test_only_bound_execution_can_end_agent_card(tmp_path):
    client = _make_client(tmp_path)
    store = get_agent_board_store()
    project = store.create(
        user_id="u1", name="Board", description="", workspace_path="/root/board", create_mode="local",
    )
    headers = _auth()
    paths = {}
    for assignee in ("user", "agent"):
        task = store.create_task(project.id, title=assignee, status=AgentBoardTaskStatus.TODO,
                                 assignee_type=assignee, assignee_name="")
        paths[assignee] = f"/api/agent-board/projects/{project.id}/board-tasks/{task.id}"
    for status in ("running", "ended", "archive"):
        response = client.patch(paths["agent"], headers=headers, json={"status": status})
        assert response.status_code == 409
    for status in ("ended", "archive"):
        response = client.patch(paths["user"], headers=headers, json={"status": status})
        assert response.status_code == 200
        assert response.json()["status"] == status
