from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from blade_agent.server.app import create_app
from blade_agent.server.deps import (
    get_agent_board_store,
    get_engine,
    get_sandbox_port_pool,
    get_user_db,
)
from blade_agent.server.routes import agent_board as agent_board_routes
from blade_agent.services.sandbox_port_pool import PortBinding, SandboxPortPoolExhausted
from auth_test_utils import get_current_auth_harness


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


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


class _ExhaustedPortPool:
    def allocate(self, _session_id: str) -> None:
        raise SandboxPortPoolExhausted("端口池已耗尽")


def _assert_default_port_bindings(bindings: list[PortBinding]) -> None:
    assert len(bindings) == 3
    assert all(binding.host_port == binding.container_port for binding in bindings)
    assert all(21000 <= binding.host_port <= 25000 for binding in bindings)


def test_agent_board_project_bootstrap_allocates_default_ports(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        json={
            "name": "Ports",
            "description": "",
            "dir_path": "/root/ports-app",
            "create_mode": "blank",
        },
    )

    assert response.status_code == 200
    session_id = response.json()["initialization_session_id"]
    _assert_default_port_bindings(get_sandbox_port_pool().list_by_session(session_id))


def test_agent_board_task_auto_run_allocates_default_ports(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    project_response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        json={
            "name": "Task Ports",
            "description": "",
            "dir_path": "/root/task-ports-app",
            "create_mode": "blank",
        },
    )
    assert project_response.status_code == 200
    project_id = project_response.json()["id"]
    calls: list[dict[str, object]] = []

    async def fake_run_task_headless(**kwargs: object) -> None:
        calls.append(kwargs)

    monkeypatch.setattr(agent_board_routes, "_run_task_headless", fake_run_task_headless)

    task_response = client.post(
        f"/api/agent-board/projects/{project_id}/board-tasks",
        headers=_auth(),
        json={
            "title": "实现首页",
            "assignee_type": "agent",
            "assignee_name": "default",
            "status": "not_started",
            "solution_id": "app-dev",
            "biz_role_id": "default",
        },
    )

    assert task_response.status_code == 200
    session_id = task_response.json()["session_id"]
    assert calls[0]["session_id"] == session_id
    _assert_default_port_bindings(get_sandbox_port_pool().list_by_session(session_id))


def test_agent_board_project_bootstrap_port_exhaustion_rolls_back_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    monkeypatch.setattr(
        agent_board_routes,
        "get_sandbox_port_pool",
        lambda: _ExhaustedPortPool(),
    )

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        json={
            "name": "Exhausted",
            "description": "",
            "dir_path": "/root/exhausted-app",
            "create_mode": "blank",
        },
    )

    assert response.status_code == 409
    assert response.json() == {"detail": "端口池已耗尽"}
    assert get_engine().list_sessions(user_id="u1") == []
    assert get_agent_board_store().list_for_user("u1") == []
