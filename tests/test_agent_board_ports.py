from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from blade_agent.host.agent_board.models import (
    AgentBoardTaskRunState,
    AgentBoardTaskStatus,
)
from blade_agent.host.agent_board import AgentBoardStore, PortLeaseExhaustedError
from blade_agent.host.agent_board import _port_lease_store as port_lease_store
from blade_agent.server.app import create_app
from blade_agent.server.deps import (
    get_agent_board_store,
    get_engine,
    get_sandbox_port_pool,
    get_user_db,
)
from blade_agent.server.routes import agent_board as agent_board_routes
from blade_agent.server.routes import _agent_board_task_runs as task_run_routes
from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime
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
    assert all(
        HOST_PORT_START <= binding.host_port <= HOST_PORT_END for binding in bindings
    )


def test_app_dev_port_leases_are_idempotent_and_reclaim_stale_ports(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(port_lease_store, "PORT_LEASE_RECLAIM_GRACE_SECONDS", 0)
    store = AgentBoardStore(tmp_path / "leases.db")

    first, reused = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        service_name="frontend",
        candidate_ports=[21000, 21001],
        listening_ports=set(),
    )
    assert first.host_port == 21000
    assert reused is False

    repeated, reused = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        service_name="frontend",
        candidate_ports=[21000, 21001],
        listening_ports={21000},
    )
    assert repeated.id == first.id
    assert reused is True

    second, _ = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="2",
        runtime_user_id="u1",
        service_name="frontend",
        candidate_ports=[21000, 21001],
        listening_ports={21000},
    )
    assert second.host_port == 21001

    reclaimed, _ = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="3",
        runtime_user_id="u1",
        service_name="backend",
        candidate_ports=[21000, 21001],
        listening_ports={21001},
    )
    assert reclaimed.host_port == 21000
    assert {
        (lease.scope_id, lease.host_port)
        for lease in store.list_port_leases(
            host_id="host-1",
            runtime_user_id="u1",
        )
    } == {("2", 21001), ("3", 21000)}


def test_draft_port_lease_transfers_to_project_with_preview(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "transfer.db")
    lease, _ = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="session",
        scope_id="session-1",
        runtime_user_id="u1",
        service_name="my-web",
        candidate_ports=[21000],
        listening_ports=set(),
    )
    registered = store.register_port_preview(
        host_id="host-1",
        scope_kind="session",
        scope_id="session-1",
        runtime_user_id="u1",
        host_port=lease.host_port,
        preview_path="/app?mode=demo",
    )
    assert registered is not None

    store.transfer_session_port_leases_to_project(
        host_id="host-1",
        session_id="session-1",
        project_id=7,
        runtime_user_id="u1",
    )

    preview = store.get_registered_preview_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="7",
        runtime_user_id="u1",
    )
    assert preview is not None
    assert preview.service_name == "my-web"
    assert preview.preview_path == "/app?mode=demo"


def test_delete_port_lease_only_removes_requested_lease(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "delete-one.db")
    first, _ = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        service_name="frontend",
        candidate_ports=[21000, 21001],
        listening_ports=set(),
    )
    second, _ = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="2",
        runtime_user_id="u1",
        service_name="backend",
        candidate_ports=[21000, 21001],
        listening_ports=set(),
    )

    store.delete_port_lease(
        host_id="host-1",
        lease_id=first.id,
        runtime_user_id="u1",
    )

    assert [
        lease.id
        for lease in store.list_port_leases(
            host_id="host-1",
            runtime_user_id="u1",
        )
    ] == [second.id]


def test_port_lease_reclaims_stopped_service_after_block_is_exhausted(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(port_lease_store, "PORT_LEASE_RECLAIM_GRACE_SECONDS", 0)
    store = AgentBoardStore(tmp_path / "same-scope-reclaim.db")
    store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        service_name="old-frontend",
        candidate_ports=[21000],
        listening_ports=set(),
    )

    replacement, _ = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        service_name="frontend",
        candidate_ports=[21000],
        listening_ports=set(),
    )

    assert replacement.host_port == 21000
    assert [
        lease.service_name
        for lease in store.list_port_leases(
            host_id="host-1",
            runtime_user_id="u1",
        )
    ] == ["frontend"]


def test_newly_acquired_port_is_not_reclaimed_before_service_can_start(
    tmp_path: Path,
) -> None:
    store = AgentBoardStore(tmp_path / "acquire-grace.db")
    store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        service_name="frontend",
        candidate_ports=[21000],
        listening_ports=set(),
    )

    with pytest.raises(PortLeaseExhaustedError):
        store.acquire_port_lease(
            host_id="host-1",
            scope_kind="project",
            scope_id="2",
            runtime_user_id="u1",
            service_name="frontend",
            candidate_ports=[21000],
            listening_ports=set(),
        )


def test_concurrent_same_service_acquire_returns_one_lease(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "concurrent-acquire.db")

    def acquire():
        return store.acquire_port_lease(
            host_id="host-1",
            scope_kind="project",
            scope_id="1",
            runtime_user_id="u1",
            service_name="frontend",
            candidate_ports=[21000, 21001],
            listening_ports=set(),
        )

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(lambda _index: acquire(), range(2)))

    assert {lease.id for lease, _reused in results} == {results[0][0].id}
    assert sorted(reused for _lease, reused in results) == [False, True]
    assert len(
        store.list_scope_port_leases(
            host_id="host-1",
            scope_kind="project",
            scope_id="1",
            runtime_user_id="u1",
        )
    ) == 1


def test_agent_board_project_bootstrap_uses_shared_user_ports(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        json={
            "name": "Ports",
            "description": "",
            "workspace_path": "/root/ports-app",
            "create_mode": "blank",
        },
    )

    assert response.status_code == 200
    _assert_user_port_block(get_sandbox_port_pool().list_user_block("u1"))


@pytest.mark.usefixtures("monkeypatch")
def test_agent_task_create_returns_todo_and_queues_run(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    project_response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        json={
            "name": "Task Ports",
            "description": "",
            "workspace_path": "/root/task-ports-app",
            "create_mode": "blank",
        },
    )
    assert project_response.status_code == 200
    project_id = project_response.json()["id"]

    scheduled: list[int] = []
    monkeypatch.setattr(
        task_run_routes,
        "schedule_task_run",
        lambda run_id: scheduled.append(run_id),
    )

    task_response = client.post(
        f"/api/agent-board/projects/{project_id}/board-tasks",
        headers=_auth(),
        json={
            "title": "实现首页",
            "assignee_type": "agent",
            "assignee_name": "default",
            "solution_id": "app-dev",
            "biz_role_id": "default",
        },
    )

    assert task_response.status_code == 200
    payload = task_response.json()
    assert payload["status"] == "todo"
    assert payload["active_run_id"] == scheduled[0].id


def test_human_task_does_not_create_execution_run(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    project_response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        json={
            "name": "Human Task",
            "description": "",
            "workspace_path": "/root/human-task-app",
            "create_mode": "blank",
        },
    )
    assert project_response.status_code == 200
    project_id = project_response.json()["id"]
    scheduled: list[int] = []
    monkeypatch.setattr(
        task_run_routes,
        "schedule_task_run",
        lambda run: scheduled.append(run.id),
    )

    response = client.post(
        f"/api/agent-board/projects/{project_id}/board-tasks",
        headers=_auth(),
        json={
            "title": "确认范围",
            "assignee_type": "user",
            "assignee_name": "产品负责人",
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "todo"
    assert payload["active_run_id"] is None
    assert payload["session_id"] is None
    assert scheduled == []


def test_finished_human_task_cannot_be_started(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    project_response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        json={
            "name": "Finished Task",
            "description": "",
            "workspace_path": "/root/finished-task-app",
            "create_mode": "blank",
        },
    )
    assert project_response.status_code == 200
    project_id = project_response.json()["id"]
    task = get_agent_board_store().create_task(
        project_id,
        title="已经结束",
        status=AgentBoardTaskStatus.DONE,
        assignee_type="user",
        assignee_name="user-u1",
        assignee_user_id="u1",
    )

    response = client.post(
        f"/api/agent-board/projects/{project_id}/board-tasks/{task.id}/start",
        headers=_auth(),
    )

    assert response.status_code == 409
    assert response.json()["detail"] == "任务当前状态不能发起"
    unchanged = get_agent_board_store().get_task(task.id, project_id)
    assert unchanged is not None
    assert unchanged.status == AgentBoardTaskStatus.DONE
    assert unchanged.session_id is None


def test_human_task_uses_project_runtime_binding(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    project = get_agent_board_store().create(
        user_id="u1",
        name="Runtime Bound",
        description="",
        workspace_path="/root/runtime-bound",
        create_mode="blank",
    )
    task = get_agent_board_store().create_task(
        project.id,
        title="人工处理",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="user",
        assignee_name="user-u1",
        assignee_user_id="u1",
    )
    project_runtime = ProjectRuntime(
        runtime_type="sandbox",
        home_path="/project-home",
        host_home=tmp_path / "project-home",
    )
    bound: list[ProjectRuntime] = []

    def fake_project_runtime(project_id: int, user_id: str) -> ProjectRuntime:
        assert project_id == project.id
        assert user_id == "u1"
        return project_runtime

    def fake_default_project_runtime(_user_id: str) -> ProjectRuntime:
        raise AssertionError("human task must use the project runtime")

    def fake_bind_session_runtime_record(
        _session_id: str,
        runtime: ProjectRuntime,
    ) -> None:
        bound.append(runtime)

    class FakeEngine:
        def create_session(self, **kwargs: object) -> str:
            assert kwargs["workspace_path"] == project.workspace_path
            assert kwargs["materialize_workspace"] is True
            hook = kwargs["pre_workspace_hook"]
            assert callable(hook)
            hook("human-session", tmp_path)
            return "human-session"

    monkeypatch.setattr(agent_board_routes, "project_runtime", fake_project_runtime)
    monkeypatch.setattr(
        agent_board_routes,
        "default_project_runtime",
        fake_default_project_runtime,
    )
    monkeypatch.setattr(
        agent_board_routes,
        "bind_session_runtime_record",
        fake_bind_session_runtime_record,
    )
    monkeypatch.setattr(agent_board_routes, "get_engine", lambda: FakeEngine())
    monkeypatch.setattr(
        agent_board_routes,
        "resolve_bootstrap_model",
        lambda _user_id: "test-model",
    )

    response = client.post(
        f"/api/agent-board/projects/{project.id}/board-tasks/{task.id}/start",
        headers=_auth("u1"),
    )

    assert response.status_code == 200
    assert response.json()["session_id"] == "human-session"
    assert bound == [project_runtime]
    updated = get_agent_board_store().get_task(task.id, project.id)
    assert updated is not None
    assert updated.session_id == "human-session"


def test_reassigning_agent_task_to_human_preserves_workspace(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    project_response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        json={
            "name": "Human Handoff",
            "description": "",
            "workspace_path": "/root/human-handoff",
            "create_mode": "blank",
        },
    )
    project_id = project_response.json()["id"]
    store = get_agent_board_store()
    task = store.create_task(
        project_id,
        title="已完成的智能体任务",
        status=AgentBoardTaskStatus.REVIEW,
        assignee_type="agent",
        assignee_name="default",
        origin_session_id="old-origin-session",
        execution_json=(
            '{"mode":"git_worktree","workspace_path":"/workspace/task",'
            '"worktree_root":"/home/user/.blade/worktrees/1/task-1"}'
        ),
    )
    monkeypatch.setattr(
        agent_board_routes,
        "_require_project_session",
        lambda *_args: None,
    )

    response = client.patch(
        f"/api/agent-board/projects/{project_id}/board-tasks/{task.id}",
        headers=_auth(),
        json={
            "assignee_type": "user",
            "assignee_name": "产品负责人",
        },
    )

    assert response.status_code == 200
    updated = store.get_task(task.id, project_id)
    assert updated is not None
    assert updated.assignee_type == "user"
    assert updated.origin_session_id is None
    assert updated.execution_json == task.execution_json


def test_repeating_agent_type_preserves_omitted_configuration(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    project_response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        json={
            "name": "Configured Agent",
            "description": "",
            "workspace_path": "/root/configured-agent",
            "create_mode": "blank",
        },
    )
    project_id = project_response.json()["id"]
    store = get_agent_board_store()
    config = store.add_agent_config(
        project_id,
        alias="开发智能体",
        agent_key="developer",
        solution_id="app-dev",
        biz_role_id="developer",
    )
    task = store.create_task(
        project_id,
        title="继续开发",
        status=AgentBoardTaskStatus.RUNNING,
        assignee_type="agent",
        assignee_name="developer",
        agent_config_id=config.id,
        solution_id="app-dev",
        biz_role_id="developer",
    )

    response = client.patch(
        f"/api/agent-board/projects/{project_id}/board-tasks/{task.id}",
        headers=_auth(),
        json={"assignee_type": "agent"},
    )

    assert response.status_code == 200
    updated = store.get_task(task.id, project_id)
    assert updated is not None
    assert updated.agent_config_id == config.id
    assert updated.assignee_name == "developer"
    assert updated.solution_id == "app-dev"
    assert updated.biz_role_id == "developer"


def test_task_events_endpoint_returns_only_active_run(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    project_response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        json={
            "name": "Run Events",
            "description": "",
            "workspace_path": "/root/run-events",
            "create_mode": "blank",
        },
    )
    project_id = project_response.json()["id"]
    store = get_agent_board_store()
    task = store.create_task(
        project_id,
        title="返工任务",
        status=AgentBoardTaskStatus.REVIEW,
        assignee_type="agent",
        assignee_name="default",
    )
    first = store.create_task_run(task.id, project_id)
    assert first is not None
    assert store.claim_task_run(first.id)
    assert store.finish_task_run(
        first.id,
        state=AgentBoardTaskRunState.FAILED,
    )
    second = store.create_task_run(task.id, project_id)
    assert second is not None
    for run, description in (
        (first, "上一轮结果"),
        (second, "当前轮进展"),
    ):
        store.add_task_event(
            project_id=project_id,
            task_id=task.id,
            run_id=run.id,
            session_id="board",
            source_id=f"event:{run.id}",
            kind="tool_description",
            description=description,
        )

    response = client.get(
        f"/api/agent-board/projects/{project_id}/board-tasks/{task.id}/events",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert [event["description"] for event in response.json()] == ["当前轮进展"]


def test_agent_board_project_bootstrap_port_exhaustion_rolls_back_session(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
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
            "workspace_path": "/root/exhausted-app",
            "create_mode": "blank",
        },
    )

    assert response.status_code == 409
    assert response.json() == {"detail": "端口池已耗尽"}
    assert get_engine().list_sessions(user_id="u1") == []
    assert get_agent_board_store().list_for_user("u1") == []
