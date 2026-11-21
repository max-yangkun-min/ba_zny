from __future__ import annotations

import pytest

import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.host.agent_board.models import AgentBoardTaskStatus
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_engine, get_user_db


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


def test_ended_tasks_stay_ended_until_archived(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    app_root = user_home / "archive-app"
    app_root.mkdir(parents=True)
    create_project = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        json={
            "name": "Archive App",
            "description": "",
            "create_mode": "local",
            "source_path": "/root/archive-app",
        },
    )
    assert create_project.status_code == 200
    project_id = create_project.json()["id"]
    store = get_agent_board_store()
    task = store.create_task(
        project_id,
        title="已完成任务",
        status=AgentBoardTaskStatus.ENDED,
        assignee_type="agent",
        assignee_name="default",
    )
    old_done_time = (datetime.now(timezone.utc) - timedelta(days=3)).isoformat()
    db_path = tmp_path / "workspace" / ".sessions.db"
    raw = sqlite3.connect(str(db_path))
    try:
        raw.execute(
            "UPDATE agent_board_task SET updated_at = ? WHERE id = ?",
            (old_done_time, task.id),
        )
        raw.commit()
    finally:
        raw.close()

    response = client.get(
        f"/api/agent-board/projects/{project_id}/board-tasks", headers=_auth()
    )

    assert response.status_code == 200
    archived_task = next(item for item in response.json() if item["id"] == task.id)
    assert archived_task["status"] == "ended"
    assert archived_task["updated_at"] == old_done_time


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
