from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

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


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace)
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


def test_acquire_hands_out_a_different_port_every_time(
    tmp_path: Path,
) -> None:
    """同一个应用连着申请两次要拿到两个端口——起前后端两个服务是标准流程。

    曾经这里会把「还没跑过服务的端口」再发一次，结果前后端被配到同一个端口。
    """
    store = AgentBoardStore(tmp_path / "distinct.db")

    first = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        candidate_ports=[21000, 21001],
        listening_ports=set(),
    )
    second = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        candidate_ports=[21000, 21001],
        listening_ports=set(),
    )

    assert (first.host_port, second.host_port) == (21000, 21001)
    assert sorted(
        lease.host_port
        for lease in store.list_scope_port_leases(
            host_id="host-1",
            scope_kind="project",
            scope_id="1",
            runtime_user_id="u1",
        )
    ) == [21000, 21001]


def test_exhausted_block_reclaims_the_least_recently_active_port(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """端口块用满时挑最久没活动的，不是端口号最小的。"""
    monkeypatch.setattr(port_lease_store, "PORT_LEASE_RECLAIM_GRACE_SECONDS", 0)
    store = AgentBoardStore(tmp_path / "exhausted.db")
    for scope_id, port in (("1", 21000), ("2", 21001)):
        store.acquire_port_lease(
            host_id="host-1",
            scope_kind="project",
            scope_id=scope_id,
            runtime_user_id="u1",
            candidate_ports=[port],
            listening_ports=set(),
        )
    # 21000 后来还活动过，21001 没有：该被收走的是 21001。
    store.sync_port_observations(
        host_id="host-1",
        runtime_user_id="u1",
        managed_ports={21000, 21001},
        observations=[
            port_lease_store.PortObservation(port=21000, command="", scope=None)
        ],
    )

    taken = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="3",
        runtime_user_id="u1",
        candidate_ports=[21000, 21001],
        listening_ports=set(),
    )

    assert taken.host_port == 21001
    assert {
        (lease.scope_id, lease.host_port)
        for lease in store.list_port_leases(host_id="host-1", runtime_user_id="u1")
    } == {("1", 21000), ("3", 21001)}


def test_exhausted_block_never_reclaims_the_requesting_app_own_port(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """要更多端口，不该靠拆自己已有的服务来满足。"""
    monkeypatch.setattr(port_lease_store, "PORT_LEASE_RECLAIM_GRACE_SECONDS", 0)
    store = AgentBoardStore(tmp_path / "own-port.db")
    store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        candidate_ports=[21000],
        listening_ports=set(),
    )

    with pytest.raises(PortLeaseExhaustedError):
        store.acquire_port_lease(
            host_id="host-1",
            scope_kind="project",
            scope_id="1",
            runtime_user_id="u1",
            candidate_ports=[21000],
            listening_ports=set(),
        )


def test_draft_port_lease_transfers_to_project_with_preview(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "transfer.db")
    lease = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="session",
        scope_id="session-1",
        runtime_user_id="u1",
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
    assert preview.preview_path == "/app?mode=demo"


def test_delete_port_lease_only_removes_requested_lease(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "delete-one.db")
    first = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        candidate_ports=[21000, 21001],
        listening_ports=set(),
    )
    second = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="2",
        runtime_user_id="u1",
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


def test_newly_acquired_port_is_not_reclaimed_before_service_can_start(
    tmp_path: Path,
) -> None:
    store = AgentBoardStore(tmp_path / "acquire-grace.db")
    store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        candidate_ports=[21000],
        listening_ports=set(),
    )

    with pytest.raises(PortLeaseExhaustedError):
        store.acquire_port_lease(
            host_id="host-1",
            scope_kind="project",
            scope_id="2",
            runtime_user_id="u1",
            candidate_ports=[21000],
            listening_ports=set(),
        )


def test_idle_port_lease_is_reclaimed_before_the_block_runs_out(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(port_lease_store, "PORT_LEASE_RECLAIM_GRACE_SECONDS", 0)
    monkeypatch.setattr(port_lease_store, "PORT_LEASE_IDLE_RECLAIM_SECONDS", 0)
    store = AgentBoardStore(tmp_path / "idle-reclaim.db")
    for scope_id in ("1", "2"):
        store.acquire_port_lease(
            host_id="host-1",
            scope_kind="project",
            scope_id=scope_id,
            runtime_user_id="u1",
            candidate_ports=[21000, 21001, 21002],
            listening_ports=set(),
        )

    reclaimed = store.reclaim_idle_port_leases(
        host_id="host-1",
        runtime_user_id="u1",
        listening_ports={21001},
    )

    assert [item.host_port for item in reclaimed] == [21000]
    assert [
        lease.host_port
        for lease in store.list_port_leases(host_id="host-1", runtime_user_id="u1")
    ] == [21001]


def test_released_port_can_be_taken_by_another_app(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "release.db")
    store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        candidate_ports=[21000],
        listening_ports=set(),
    )

    released = store.release_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        host_port=21000,
    )

    assert released is not None
    assert released.host_port == 21000
    assert store.list_port_leases(host_id="host-1", runtime_user_id="u1") == []
    taken = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="2",
        runtime_user_id="u1",
        candidate_ports=[21000],
        listening_ports=set(),
    )
    assert taken.host_port == 21000


def test_releasing_a_port_this_app_does_not_hold_reports_nothing(
    tmp_path: Path,
) -> None:
    store = AgentBoardStore(tmp_path / "release-missing.db")
    store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        candidate_ports=[21000],
        listening_ports=set(),
    )

    assert (
        store.release_port_lease(
            host_id="host-1",
            scope_kind="project",
            scope_id="1",
            runtime_user_id="u1",
            host_port=21001,
        )
        is None
    )
    assert len(store.list_port_leases(host_id="host-1", runtime_user_id="u1")) == 1


def test_reclaim_keeps_the_requesting_app_own_stopped_service(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """自己停着的服务不能在自己申请端口时被收走，否则重启就换端口了。"""
    monkeypatch.setattr(port_lease_store, "PORT_LEASE_RECLAIM_GRACE_SECONDS", 0)
    monkeypatch.setattr(port_lease_store, "PORT_LEASE_IDLE_RECLAIM_SECONDS", 0)
    store = AgentBoardStore(tmp_path / "keep-own.db")
    for scope_id in ("1", "2"):
        store.acquire_port_lease(
            host_id="host-1",
            scope_kind="project",
            scope_id=scope_id,
            runtime_user_id="u1",
            candidate_ports=[21000, 21001],
            listening_ports=set(),
        )

    reclaimed = store.reclaim_idle_port_leases(
        host_id="host-1",
        runtime_user_id="u1",
        listening_ports=set(),
        keep_scope=("project", "1"),
    )

    assert [item.scope_id for item in reclaimed] == ["2"]
    assert [
        (lease.scope_id, lease.host_port)
        for lease in store.list_port_leases(host_id="host-1", runtime_user_id="u1")
    ] == [("1", 21000)]


def test_running_service_keeps_its_port_after_being_marked_active(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(port_lease_store, "PORT_LEASE_RECLAIM_GRACE_SECONDS", 0)
    monkeypatch.setattr(port_lease_store, "PORT_LEASE_IDLE_RECLAIM_SECONDS", 3600)
    store = AgentBoardStore(tmp_path / "active-keep.db")
    store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        candidate_ports=[21000],
        listening_ports=set(),
    )
    store.sync_port_observations(
        host_id="host-1",
        runtime_user_id="u1",
        managed_ports={21000, 21001, 21002},
        observations=[
            port_lease_store.PortObservation(
                port=21000, command="node vite dev", scope=None
            )
        ],
    )

    reclaimed = store.reclaim_idle_port_leases(
        host_id="host-1",
        runtime_user_id="u1",
        listening_ports=set(),
    )

    assert reclaimed == []
    lease = store.list_port_leases(host_id="host-1", runtime_user_id="u1")[0]
    assert lease.last_active_at is not None


def test_long_running_service_is_not_reclaimed_right_after_it_stops(
    tmp_path: Path,
) -> None:
    """服务停掉的那一刻不能立刻被别的项目抢走端口，重启还要一会儿。"""
    store = AgentBoardStore(tmp_path / "just-stopped.db")
    store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id="1",
        runtime_user_id="u1",
        candidate_ports=[21000],
        listening_ports=set(),
    )
    # 申请很久以前发生，但服务刚刚才停：启动保护期要按最近一次活跃时间算。
    store.sync_port_observations(
        host_id="host-1",
        runtime_user_id="u1",
        managed_ports={21000, 21001, 21002},
        observations=[
            port_lease_store.PortObservation(
                port=21000, command="node vite dev", scope=None
            )
        ],
    )
    _backdate_lease_acquired_at(store, port=21000)

    with pytest.raises(PortLeaseExhaustedError):
        store.acquire_port_lease(
            host_id="host-1",
            scope_kind="project",
            scope_id="2",
            runtime_user_id="u1",
            candidate_ports=[21000],
            listening_ports=set(),
        )


def _backdate_lease_acquired_at(store: AgentBoardStore, *, port: int) -> None:
    import sqlalchemy as sa

    from blade_agent.host.db_models import AppDevPortLeaseRow

    with store._sessionmaker() as session:
        session.execute(
            sa.update(AppDevPortLeaseRow)
            .where(AppDevPortLeaseRow.host_port == port)
            .values(acquired_at="2020-01-01T00:00:00+00:00")
        )
        session.commit()


def test_concurrent_acquires_get_distinct_ports(tmp_path: Path) -> None:
    """并发申请各拿各的端口，不会撞上端口唯一约束，也不会两个请求共用一个。"""
    store = AgentBoardStore(tmp_path / "concurrent-acquire.db")

    def acquire():
        return store.acquire_port_lease(
            host_id="host-1",
            scope_kind="project",
            scope_id="1",
            runtime_user_id="u1",
            candidate_ports=[21000, 21001],
            listening_ports=set(),
        )

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(lambda _index: acquire(), range(2)))

    assert sorted(lease.host_port for lease in results) == [21000, 21001]
    assert len({lease.id for lease in results}) == 2
    assert len(
        store.list_scope_port_leases(
            host_id="host-1",
            scope_kind="project",
            scope_id="1",
            runtime_user_id="u1",
        )
    ) == 2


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


@pytest.mark.parametrize(
    ("solution_id", "imported_skills"),
    [
        ("chat", ("org/skill",)),
        ("org/chat", ("org/skill",)),
        ("org/plain", ()),
    ],
)
def test_agent_task_saves_owner_credential_before_queuing_imported_skill(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    solution_id: str,
    imported_skills: tuple[str, ...],
) -> None:
    client = _make_client(tmp_path)
    project_id = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        json={
            "name": "Imported Skill Task",
            "description": "",
            "workspace_path": "/root/imported-skill-task",
            "create_mode": "blank",
        },
    ).json()["id"]
    events: list[str] = []
    solution = SimpleNamespace(imported_skills=imported_skills, roles=())

    def get_solution(_id: str) -> SimpleNamespace:
        if solution_id.startswith("org/"):
            raise agent_board_routes.SolutionNotFound(_id)
        return solution

    def resolve_solution(_id: str, *, viewer_token: str | None) -> tuple[SimpleNamespace, bool]:
        assert _id == solution_id
        # 远端方案按发起人自己的 Hub 凭证判可见
        assert viewer_token == "hub-pat"
        return solution, False

    def release_solution(staged: SimpleNamespace) -> None:
        assert staged is solution
        events.append("release")

    monkeypatch.setattr(
        agent_board_routes,
        "get_engine",
        lambda: SimpleNamespace(
            solution_registry=SimpleNamespace(get=get_solution),
            solution_for_new_session=resolve_solution,
            release_staged_solution=release_solution,
        ),
    )

    async def resolve_pat(user_id: str, *, bearer_token: str | None) -> str:
        assert user_id == "u1"
        assert bearer_token == token
        events.append("pat")
        return "hub-pat"

    monkeypatch.setattr(
        agent_board_routes, "get_registry_pat_for_user_async", resolve_pat
    )
    monkeypatch.setattr(
        task_run_routes,
        "schedule_task_run",
        lambda _run: events.append("dispatch"),
    )
    headers = _auth()
    token = headers["Authorization"].removeprefix("Bearer ")

    response = client.post(
        f"/api/agent-board/projects/{project_id}/board-tasks",
        headers=headers,
        json={
            "title": "生成报告",
            "assignee_type": "agent",
            "assignee_name": "default",
            "solution_id": solution_id,
            "biz_role_id": "default",
        },
    )

    assert response.status_code == 200
    assert events == (
        (["pat", "release"] if solution_id.startswith("org/") else [])
        + (["pat"] if imported_skills else [])
        + ["dispatch"]
    )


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
        solution_id="customer/chat",
        biz_role_id="default",
    )
    project_runtime = ProjectRuntime(
        runtime_type="sandbox",
        home_path="/project-home",
        host_home=tmp_path / "project-home",
    )
    bound: list[ProjectRuntime] = []

    async def fake_project_runtime(project_id: int, user_id: str) -> ProjectRuntime:
        assert project_id == project.id
        assert user_id == "u1"
        return project_runtime

    async def fake_default_project_runtime(_user_id: str) -> ProjectRuntime:
        raise AssertionError("human task must use the project runtime")

    def fake_bind_session_runtime_record(
        _session_id: str,
        runtime: ProjectRuntime,
    ) -> None:
        bound.append(runtime)

    class FakeEngine:
        async def ensure_user_home_async(self, _user_id: str) -> Path:
            return tmp_path

        def create_session(self, **kwargs: object) -> str:
            assert kwargs["workspace_path"] == project.workspace_path
            assert kwargs["materialize_workspace"] is True
            assert kwargs["registry_token"] == "user-hub-token"
            hook = kwargs["pre_workspace_hook"]
            assert callable(hook)
            hook("human-session", tmp_path)
            return "human-session"

    monkeypatch.setattr(agent_board_routes, "project_runtime", fake_project_runtime)
    monkeypatch.setattr(
        agent_board_routes,
        "get_registry_pat_for_user",
        lambda _user_id, *, bearer_token: "user-hub-token" if bearer_token else None,
    )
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


def test_taken_over_human_task_keeps_both_sessions_linked(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """接管会换掉任务上的会话指针，被换下来的会话仍要说得出自己属于哪个任务。

    侧栏靠 board_task_origin_session_id 把看板对话挂到发起它的对话下面。这个
    关系如果从任务反查，接管之后旧会话就查不到了，会变成一条来路不明的根对话。
    """
    client = _make_client(tmp_path)
    project = get_agent_board_store().create(
        user_id="u1",
        name="Takeover",
        description="",
        workspace_path="/root/takeover",
        create_mode="blank",
    )
    task = get_agent_board_store().create_task(
        project.id,
        title="人工处理",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="user",
        assignee_name="user-u1",
        assignee_user_id="u1",
        origin_session_id="origin-chat",
    )

    created_sessions: list[str] = []

    class FakeEngine:
        session_manager = type(
            "FakeSessionManager", (), {"index": {}}
        )()

        async def ensure_user_home_async(self, _user_id: str) -> Path:
            return tmp_path

        def create_session(self, **kwargs: object) -> str:
            session_id = f"human-session-{len(created_sessions) + 1}"
            hook = kwargs["pre_workspace_hook"]
            assert callable(hook)
            hook(session_id, tmp_path)
            created_sessions.append(session_id)
            return session_id

    monkeypatch.setattr(agent_board_routes, "get_engine", lambda: FakeEngine())
    monkeypatch.setattr(
        agent_board_routes,
        "bind_session_runtime_record",
        lambda *_args: None,
    )
    monkeypatch.setattr(
        agent_board_routes,
        "resolve_bootstrap_model",
        lambda _user_id: "test-model",
    )

    start_url = (
        f"/api/agent-board/projects/{project.id}/board-tasks/{task.id}/start"
    )
    assert client.post(start_url, headers=_auth("u1")).status_code == 200
    assert client.post(start_url, headers=_auth("u1")).status_code == 200
    assert created_sessions == ["human-session-1", "human-session-2"]

    # 任务只记得最后一次接管的会话
    latest = get_agent_board_store().get_task(task.id, project.id)
    assert latest is not None
    assert latest.session_id == "human-session-2"

    listed = client.get(
        f"/api/agent-board/projects/{project.id}/sessions",
        headers=_auth("u1"),
    )
    assert listed.status_code == 200
    links = {item["session_id"]: item for item in listed.json()}
    for session_id in created_sessions:
        assert links[session_id]["board_task_id"] == task.id
        assert links[session_id]["board_task_origin_session_id"] == "origin-chat"
