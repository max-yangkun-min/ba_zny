from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from blade_agent.host.agent_board.models import (
    AgentBoardProject,
    AgentBoardTask,
    AgentBoardTaskStatus,
)
from blade_agent.server.app import create_app
from blade_agent.server.deps import (
    get_agent_board_store,
    get_engine,
    get_sandbox_port_pool,
    get_user_db,
)
from blade_agent.server.routes import agent_board as agent_board_routes
from blade_agent.services.sandbox_port_pool import (
    DEFAULT_USER_BLOCK_SIZE,
    HOST_PORT_END,
    HOST_PORT_START,
    PortBinding,
    SandboxPortPoolExhausted,
)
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
    def ensure_user_block(self, _user_id: str) -> None:
        raise SandboxPortPoolExhausted("端口池已耗尽")


def _assert_user_port_block(bindings: list[PortBinding]) -> None:
    assert len(bindings) == DEFAULT_USER_BLOCK_SIZE
    assert all(binding.host_port == binding.container_port for binding in bindings)
    assert all(HOST_PORT_START <= binding.host_port <= HOST_PORT_END for binding in bindings)


@pytest.mark.asyncio
async def test_agent_board_task_auto_run_accepts_todo_status(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    status = AgentBoardTaskStatus.TODO
    project = AgentBoardProject(
        id=7,
        user_id="u1",
        name="Task Auto Run",
        description="",
        dir_path="/root/task-auto-run",
        create_mode="blank",
        status="running",
        created_at="2026-01-01T00:00:00+00:00",
        updated_at="2026-01-01T00:00:00+00:00",
    )
    task = AgentBoardTask(
        id=4,
        project_id=project.id,
        title="实现首页",
        description="",
        status=status,
        assignee_type="agent",
        assignee_name="default",
        agent_config_id=None,
        session_id=None,
        solution_id="app-dev",
        biz_role_id="default",
        origin_session_id=None,
        created_at="2026-01-01T00:00:00+00:00",
        updated_at="2026-01-01T00:00:00+00:00",
    )
    calls: list[tuple[str, object]] = []

    class FakeStore:
        current_task = task

        def get_for_user(self, project_id: int, user_id: str) -> AgentBoardProject | None:
            assert project_id == project.id
            assert user_id == "u1"
            return project

        def update_task(self, task_id: int, project_id: int, **updates: object) -> AgentBoardTask:
            assert task_id == task.id
            assert project_id == project.id
            calls.append(("update_task", updates))
            self.current_task = replace(self.current_task, **updates)
            return self.current_task

        def get_task(self, task_id: int, project_id: int) -> AgentBoardTask | None:
            assert task_id == task.id
            assert project_id == project.id
            return self.current_task

        def add_session(self, **kwargs: object) -> None:
            calls.append(("add_session", kwargs))

    class FakeEngine:
        def create_session(self, **kwargs: object) -> str:
            calls.append(("create_session", kwargs))
            return "session-auto"

    fake_store = FakeStore()

    async def fake_emit_board_task_changed(
        _project_id: int, _task: AgentBoardTask, _action: str
    ) -> None:
        calls.append(("emit", _task.session_id))

    async def fake_run_task_headless(**kwargs: object) -> None:
        calls.append(("run_headless", kwargs))

    monkeypatch.setattr(agent_board_routes, "get_agent_board_store", lambda: fake_store)
    monkeypatch.setattr(agent_board_routes, "get_engine", lambda: FakeEngine())
    monkeypatch.setattr(
        agent_board_routes, "emit_board_task_changed", fake_emit_board_task_changed
    )
    monkeypatch.setattr(agent_board_routes, "_run_task_headless", fake_run_task_headless)
    monkeypatch.setattr(agent_board_routes, "resolve_bootstrap_model", lambda _user_id: None)

    await agent_board_routes._maybe_auto_run_task(project.id, task, "u1")

    assert ("emit", "session-auto") in calls
    run_calls = [payload for name, payload in calls if name == "run_headless"]
    assert len(run_calls) == 1
    assert run_calls[0]["session_id"] == "session-auto"


def test_agent_board_project_bootstrap_uses_shared_user_ports(tmp_path: Path) -> None:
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
    port_pool = get_sandbox_port_pool()
    _assert_user_port_block(port_pool.list_user_block("u1"))


def test_agent_board_task_auto_run_uses_shared_user_ports(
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
            "status": "todo",
            "solution_id": "app-dev",
            "biz_role_id": "default",
        },
    )

    assert task_response.status_code == 200
    session_id = task_response.json()["session_id"]
    assert calls[0]["session_id"] == session_id
    port_pool = get_sandbox_port_pool()
    _assert_user_port_block(port_pool.list_user_block("u1"))


def test_gitea_project_rejects_agent_task_runs_before_mutation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    headers = _auth()
    project_response = client.post(
        "/api/agent-board/projects",
        headers=headers,
        json={
            "name": "Legacy Gitea",
            "description": "",
            "dir_path": "/root/legacy-gitea",
            "create_mode": "blank",
        },
    )
    assert project_response.status_code == 200
    project_id = project_response.json()["id"]
    store = get_agent_board_store()
    assert store.set_code_source_for_user(project_id, "u1", code_source="gitea")

    headless_calls: list[dict[str, object]] = []

    async def fake_run_task_headless(**kwargs: object) -> None:
        headless_calls.append(kwargs)

    monkeypatch.setattr(agent_board_routes, "_run_task_headless", fake_run_task_headless)

    get_engine().session_manager.index.create(
        session_id="legacy-project-chat",
        intent="不应关联",
        user_id="u1",
        is_persistent=True,
    )
    sessions_before = store.list_sessions(project_id)
    register_response = client.post(
        f"/api/agent-board/projects/{project_id}/sessions",
        headers=headers,
        json={
            "session_id": "legacy-project-chat",
            "session_type": "conversation",
            "label": "不应关联",
        },
    )
    assert register_response.status_code == 409
    assert store.list_sessions(project_id) == sessions_before

    create_response = client.post(
        f"/api/agent-board/projects/{project_id}/board-tasks",
        headers=headers,
        json={
            "title": "不应启动",
            "assignee_type": "agent",
            "status": "todo",
        },
    )
    assert create_response.status_code == 409
    assert create_response.json() == {"detail": "项目尚未迁移到本地代码库"}
    assert store.list_tasks(project_id) == []

    user_task = store.create_task(
        project_id,
        title="待分配",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="user",
        assignee_name="",
    )
    assign_response = client.patch(
        f"/api/agent-board/projects/{project_id}/board-tasks/{user_task.id}",
        headers=headers,
        json={"assignee_type": "agent", "assignee_name": "default"},
    )
    assert assign_response.status_code == 409
    unchanged_user_task = store.get_task(user_task.id, project_id)
    assert unchanged_user_task is not None
    assert unchanged_user_task.assignee_type == "user"

    task = store.create_task(
        project_id,
        title="待返工",
        status=AgentBoardTaskStatus.REVIEW,
        assignee_type="agent",
        assignee_name="default",
        session_id="finished-session",
    )
    events_before = store.list_task_events(project_id, task.id)
    rework_response = client.post(
        f"/api/agent-board/projects/{project_id}/board-tasks/{task.id}/rework",
        headers=headers,
        json={"message": "请重新处理"},
    )
    assert rework_response.status_code == 409
    assert rework_response.json() == {"detail": "项目尚未迁移到本地代码库"}
    unchanged = store.get_task(task.id, project_id)
    assert unchanged is not None
    assert unchanged.status == AgentBoardTaskStatus.REVIEW
    assert store.list_task_events(project_id, task.id) == events_before
    assert headless_calls == []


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
