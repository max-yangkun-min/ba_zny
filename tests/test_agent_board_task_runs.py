from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest
import sqlalchemy as sa
from unittest.mock import AsyncMock

from blade_agent.host.agent_board import store as agent_board_store_module
from blade_agent.host.agent_board.models import (
    AgentBoardTaskRun,
    AgentBoardTaskRunState,
    AgentBoardTaskStatus,
)
from blade_agent.host.agent_board.store import AgentBoardStore
from blade_agent.host.agent_board.task_workspace import TaskWorkspace
from blade_agent.host.sessions import SessionStatus
from blade_agent.server import socketio_daemon
from blade_agent.server.routes import _agent_board_task_runs as task_run_routes
from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime


def _business_runner(store):
    engine = store._sessionmaker.kw["bind"]
    with engine.begin() as conn:
        conn.execute(sa.text("CREATE TABLE IF NOT EXISTS session_run_waiters(session_id TEXT,run_id TEXT,owner TEXT,state TEXT DEFAULT 'waiting',PRIMARY KEY(session_id,run_id))"))
    return SimpleNamespace(db=engine, stop=AsyncMock())


@pytest.fixture(autouse=True)
def isolated_notifications(monkeypatch):
    monkeypatch.setattr(task_run_routes, "emit_board_task_changed", AsyncMock())
    monkeypatch.setattr(task_run_routes, "notify_origin_session", AsyncMock())
    monkeypatch.setattr(task_run_routes, "sync_task_runtime_events", lambda task: None)


async def _runtime_value(runtime: ProjectRuntime) -> ProjectRuntime:
    return runtime


def _task_store(
    tmp_path: Path, solution_id: str = "app-dev"
) -> tuple[AgentBoardStore, int, int]:
    store = AgentBoardStore(tmp_path / "task-runs.db")
    project = store.create(
        user_id="u1",
        name="Task Runs",
        description="",
        workspace_path="/root/task-runs",
        create_mode="blank",
    )
    task = store.create_task(
        project.id,
        title="实现首页",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="agent",
        assignee_name="default",
        solution_id=solution_id,
        biz_role_id="default",
        origin_session_id="origin-session",
    )
    return store, project.id, task.id


def test_task_run_has_explicit_atomic_lifecycle(tmp_path: Path) -> None:
    store, project_id, task_id = _task_store(tmp_path)

    run = store.create_task_run(task_id, project_id)
    assert run is not None
    assert run.generation == 1
    assert run.state == AgentBoardTaskRunState.QUEUED

    claimed = store.claim_task_run(run.id)
    duplicate_claim = store.claim_task_run(run.id)
    assert claimed is not None
    assert claimed.state == AgentBoardTaskRunState.STARTING
    assert duplicate_claim is None

    bound = store.bind_task_run_session(run.id, session_id="task-session")
    assert bound is not None
    assert bound.session_id == "task-session"
    assert store.get_task(task_id, project_id).session_id == "task-session"

    running = store.mark_task_run_running(run.id)
    assert running is not None
    assert running.state == AgentBoardTaskRunState.RUNNING
    assert store.get_task(task_id, project_id).status == AgentBoardTaskStatus.RUNNING
    resumed = store.mark_task_run_running(run.id)
    assert resumed is not None
    assert resumed.state == AgentBoardTaskRunState.RUNNING

    finished = store.finish_task_run(
        run.id,
        state=AgentBoardTaskRunState.SUCCEEDED,
    )
    assert finished is not None
    assert finished.state == AgentBoardTaskRunState.SUCCEEDED
    assert store.get_task(task_id, project_id).status == AgentBoardTaskStatus.REVIEW


def test_stop_fences_completion_and_preserves_origin_authority(
    tmp_path: Path,
) -> None:
    store, project_id, task_id = _task_store(tmp_path)
    run = store.create_task_run(task_id, project_id)
    assert run is not None
    assert store.claim_task_run(run.id) is not None
    assert store.bind_task_run_session(run.id, session_id="task-session") is not None
    assert store.mark_task_run_running(run.id) is not None

    denied = store.request_task_run_stop(
        task_id,
        project_id,
        requester_session_id="other-session",
    )
    assert denied is None

    stop_claim = store.request_task_run_stop(
        task_id,
        project_id,
        requester_session_id="origin-session",
    )
    assert stop_claim is not None
    stopping, previous_state = stop_claim
    assert previous_state == AgentBoardTaskRunState.RUNNING
    assert stopping.state == AgentBoardTaskRunState.STOPPING
    assert store.get_task(task_id, project_id).status == AgentBoardTaskStatus.RUNNING

    late_completion = store.finish_task_run(
        run.id,
        state=AgentBoardTaskRunState.SUCCEEDED,
    )
    assert late_completion is None
    stopped = store.finish_task_run(
        run.id,
        state=AgentBoardTaskRunState.STOPPED,
    )
    assert stopped is not None
    assert store.get_task(task_id, project_id).status == AgentBoardTaskStatus.REVIEW


def test_agent_assignment_and_run_are_committed_atomically(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store, project_id, _task_id = _task_store(tmp_path)
    before_count = len(store.list_tasks(project_id))
    task = store.create_task(
        project_id,
        title="原子创建",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="agent",
        assignee_name="default",
        origin_session_id="origin-session",
        queue_run=True,
    )
    run = store.get_active_task_run(task.id, project_id)
    assert run is not None
    assert run.state == AgentBoardTaskRunState.QUEUED
    assert run.generation == 1

    def fail_run_insert(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("simulated run insert failure")

    monkeypatch.setattr(
        agent_board_store_module,
        "insert_queued_task_run",
        fail_run_insert,
    )
    with pytest.raises(RuntimeError, match="simulated"):
        store.create_task(
            project_id,
            title="不能留下孤立任务",
            status=AgentBoardTaskStatus.TODO,
            assignee_type="agent",
            assignee_name="default",
            queue_run=True,
        )
    assert len(store.list_tasks(project_id)) == before_count + 1


def test_human_to_agent_assignment_queues_run_in_same_transaction(
    tmp_path: Path,
) -> None:
    store, project_id, _task_id = _task_store(tmp_path)
    task = store.create_task(
        project_id,
        title="交给人类",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="user",
        assignee_name="张三",
    )

    updated = store.update_task(
        task.id,
        project_id,
        assignee_type="agent",
        assignee_name="default",
        origin_session_id="origin-session",
        queue_run=True,
    )

    assert updated is not None
    run = store.get_active_task_run(task.id, project_id)
    assert run is not None
    assert run.state == AgentBoardTaskRunState.QUEUED
    assert run.origin_session_id == "origin-session"


def test_new_generation_hides_stale_worker_updates(tmp_path: Path) -> None:
    store, project_id, task_id = _task_store(tmp_path)
    first = store.create_task_run(task_id, project_id)
    assert first is not None
    assert store.claim_task_run(first.id) is not None
    assert store.finish_task_run(
        first.id,
        state=AgentBoardTaskRunState.FAILED,
        error="first failed",
    )

    second = store.create_task_run(
        task_id,
        project_id,
        instruction="请修正",
        reuse_execution=True,
    )
    assert second is not None
    assert second.generation == 2
    assert second.instruction == "请修正"
    assert second.session_id is None
    assert store.get_task(task_id, project_id).active_run_id == second.id

    assert (
        store.finish_task_run(
            first.id,
            state=AgentBoardTaskRunState.SUCCEEDED,
        )
        is None
    )
    task = store.get_task(task_id, project_id)
    assert task.active_run_id == second.id
    assert task.status == AgentBoardTaskStatus.TODO


@pytest.mark.asyncio
async def test_recovery_uses_open_runs_instead_of_task_events(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store, project_id, task_id = _task_store(tmp_path)
    store.add_task_event(
        project_id=project_id,
        task_id=task_id,
        session_id="board",
        source_id="legacy-dispatch",
        kind="dispatch_requested",
        description="旧控制事件",
    )
    scheduled: list[int] = []
    monkeypatch.setattr(
        task_run_routes,
        "get_agent_board_store",
        lambda: store,
    )
    monkeypatch.setattr(
        task_run_routes,
        "_cleanup_orphan_workspaces",
        lambda: _async_value(0),
    )
    monkeypatch.setattr(
        task_run_routes,
        "schedule_task_run",
        lambda run: scheduled.append(run.id),
    )
    monkeypatch.setattr(
        task_run_routes,
        "project_runtime",
        lambda *_args: _runtime_value(
            ProjectRuntime(
                runtime_type="sandbox",
                home_path="/root",
                host_home=tmp_path,
            )
        ),
    )

    empty_result = await task_run_routes.recover_task_runs()
    assert empty_result["scheduled"] == 0
    assert scheduled == []

    run = store.create_task_run(task_id, project_id)
    assert run is not None
    queued_result = await task_run_routes.recover_task_runs()
    assert queued_result["scheduled"] == 1
    assert scheduled == [run.id]


@pytest.mark.asyncio
async def test_queued_recovery_runs_only_on_origin_session_owner(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store, project_id, task_id = _task_store(tmp_path)
    run = store.create_task_run(task_id, project_id)
    assert run is not None
    scheduled: list[int] = []
    route_target = SimpleNamespace(service_url="http://ba-2:8020")

    monkeypatch.setattr(
        task_run_routes,
        "get_agent_board_store",
        lambda: store,
    )
    monkeypatch.setattr(
        task_run_routes,
        "_cleanup_orphan_workspaces",
        lambda: _async_value(0),
    )
    monkeypatch.setattr(
        task_run_routes,
        "schedule_task_run",
        lambda item: scheduled.append(item.id),
    )
    monkeypatch.setattr(
        task_run_routes,
        "project_runtime",
        lambda *_args: _runtime_value(
            ProjectRuntime(
                runtime_type="sandbox",
                home_path="/root",
                host_home=tmp_path,
            )
        ),
    )
    monkeypatch.setattr(
        task_run_routes,
        "current_service_url_from_env",
        lambda: "http://ba-1:8020",
    )
    monkeypatch.setattr(
        task_run_routes,
        "get_session_service_route_store",
        lambda: SimpleNamespace(
            target_for_session=lambda _session_id: route_target
        ),
    )

    remote_result = await task_run_routes.recover_task_runs()
    assert remote_result["scheduled"] == 0
    assert scheduled == []

    route_target.service_url = "http://ba-1:8020"
    local_result = await task_run_routes.recover_task_runs()
    assert local_result["scheduled"] == 1
    assert scheduled == [run.id]


@pytest.mark.asyncio
async def test_session_bound_stop_settles_without_local_background(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store, project_id, task_id = _task_store(tmp_path)
    run = store.create_task_run(task_id, project_id)
    assert run is not None
    assert store.claim_task_run(run.id) is not None
    assert store.bind_task_run_session(run.id, session_id="task-session")
    assert store.mark_task_run_running(run.id)
    task = store.get_task(task_id, project_id)
    assert task is not None

    class FakeEngine:
        runner = _business_runner(store)
        session_manager = SimpleNamespace(
            index=SimpleNamespace(get=lambda _session_id: None)
        )

        @staticmethod
        def stop(_session_id: str) -> None:
            return None

        @staticmethod
        async def stop_all_background_tasks(_session_id: str) -> None:
            return None

    async def no_op_async(*_args: object, **_kwargs: object) -> None:
        return None

    monkeypatch.setattr(
        task_run_routes,
        "get_agent_board_store",
        lambda: store,
    )
    monkeypatch.setattr(task_run_routes, "get_engine", FakeEngine)
    monkeypatch.setattr(
        task_run_routes,
        "get_background_sessions",
        lambda: {},
    )
    monkeypatch.setattr(
        task_run_routes,
        "sync_task_runtime_events",
        lambda _task: None,
    )
    monkeypatch.setattr(
        task_run_routes,
        "emit_board_task_changed",
        no_op_async,
    )
    monkeypatch.setattr(
        task_run_routes,
        "notify_origin_session",
        no_op_async,
    )

    await task_run_routes.stop_task_run(
        task,
        requester_session_id="origin-session",
    )
    await asyncio.sleep(0)

    stopped = store.get_task_run(run.id)
    assert stopped is not None
    assert stopped.state == AgentBoardTaskRunState.STOPPED
    assert store.get_task(task_id, project_id).status == AgentBoardTaskStatus.REVIEW


def test_task_session_stop_fences_active_run(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store, project_id, task_id = _task_store(tmp_path)
    run = store.create_task_run(task_id, project_id)
    assert run is not None
    assert store.claim_task_run(run.id) is not None
    assert store.bind_task_run_session(run.id, session_id="task-session")
    assert store.mark_task_run_running(run.id)
    assert store.update_task(
        task_id,
        project_id,
        origin_session_id=None,
    )
    monkeypatch.setattr(
        task_run_routes,
        "get_agent_board_store",
        lambda: store,
    )

    assert task_run_routes.request_task_session_stop("other-session") is False
    assert task_run_routes.request_task_session_stop("task-session") is True
    assert task_run_routes.request_task_session_stop("task-session") is True

    stopped = store.get_task_run(run.id)
    assert stopped is not None
    assert stopped.state == AgentBoardTaskRunState.STOPPING


@pytest.mark.asyncio
async def test_success_cleans_workspace_before_publishing_review(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store, project_id, task_id = _task_store(tmp_path)
    run = store.create_task_run(task_id, project_id)
    assert run is not None
    events: list[str] = []
    workspace = TaskWorkspace(
        mode="shared_workspace",
        workspace_path="/root/task-runs",
        serial_reason="test",
        project_workspace_path="/root/task-runs",
    )

    class FakeEngine:
        runner = _business_runner(store)
        @staticmethod
        async def stop_all_background_tasks(_session_id: str) -> None:
            events.append("stop-background")

    async def fake_settle(*_args: object, **_kwargs: object) -> bool:
        events.append("publish-review")
        return True

    monkeypatch.setattr(
        task_run_routes,
        "cleanup_task_workspace",
        lambda *_args, **_kwargs: events.append("cleanup-workspace"),
    )
    monkeypatch.setattr(task_run_routes, "_settle_run", fake_settle)

    await task_run_routes._settle_successful_run(
        run,
        workspace=workspace,
        runtime=ProjectRuntime(
            runtime_type="sandbox",
            home_path="/root",
            host_home=tmp_path,
        ),
        engine=FakeEngine(),
    )

    assert events == ["cleanup-workspace", "publish-review"]


@pytest.mark.asyncio
async def test_elite_design_success_keeps_its_workspace(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """专业设计交付的原型就是工作区里的活文件，清掉目录等于把交付物删了。"""
    store, project_id, task_id = _task_store(tmp_path, solution_id="elite-design")
    run = store.create_task_run(task_id, project_id)
    assert run is not None
    run = store.claim_task_run(run.id)
    assert run is not None
    run = store.bind_task_run_session(run.id, session_id="design-session")
    assert run is not None
    assert run.solution_id == "elite-design"
    events: list[str] = []
    workspace = TaskWorkspace(
        mode="git_worktree",
        workspace_path="/root/.blade/worktrees/1/tasks/1",
        serial_reason="",
        project_workspace_path="/root/task-runs",
    )

    class FakeEngine:
        runner = _business_runner(store)
        @staticmethod
        async def stop_all_background_tasks(_session_id: str) -> None:
            events.append("stop-background")

    async def fake_settle(*_args: object, **_kwargs: object) -> bool:
        events.append("publish-review")
        return True

    monkeypatch.setattr(
        task_run_routes,
        "cleanup_task_workspace",
        lambda *_args, **_kwargs: events.append("cleanup-workspace"),
    )
    monkeypatch.setattr(task_run_routes, "_settle_run", fake_settle)

    await task_run_routes._settle_successful_run(
        run,
        workspace=workspace,
        runtime=ProjectRuntime(
            runtime_type="sandbox",
            home_path="/root",
            host_home=tmp_path,
        ),
        engine=FakeEngine(),
    )

    # 后台任务照常收尾，只是不删工作区。
    assert events == ["stop-background", "publish-review"]


def test_elite_design_run_is_a_foreground_session() -> None:
    """专业设计任务建的是前台会话，标题不带「看板任务 - 」前缀。

    左侧对话列表按 is_headless 过滤，这条判据只在服务端一处；前端不该再写一条
    「看板任务但要显示」的特判去盖它。
    """
    assert task_run_routes._is_elite_design_run(_fake_run("elite-design")) is True
    assert task_run_routes._is_elite_design_run(_fake_run(" elite-design ")) is True
    assert task_run_routes._is_elite_design_run(_fake_run("app-dev")) is False
    assert task_run_routes._is_elite_design_run(_fake_run("")) is False
    # 工作区保留与前台身份是同一个判据，不能各写一份。
    assert task_run_routes._workspace_is_scaffolding(_fake_run("elite-design")) is False
    assert task_run_routes._workspace_is_scaffolding(_fake_run("app-dev")) is True


def _fake_run(solution_id: str) -> AgentBoardTaskRun:
    return AgentBoardTaskRun(
        id=1,
        project_id=1,
        task_id=1,
        generation=1,
        state=AgentBoardTaskRunState.RUNNING,
        instruction="",
        session_id="s",
        solution_id=solution_id,
        biz_role_id="",
        origin_session_id=None,
        execution_json="{}",
        error="",
        created_at="",
        updated_at="",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("session_status", "expected_run_state"),
    [
        (SessionStatus.COMPLETED, AgentBoardTaskRunState.FAILED),
        (SessionStatus.FAILED, AgentBoardTaskRunState.FAILED),
    ],
)
async def test_recovery_settles_terminal_session_without_repeating_chat(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    session_status: SessionStatus,
    expected_run_state: AgentBoardTaskRunState,
) -> None:
    store, project_id, task_id = _task_store(tmp_path)
    run = store.create_task_run(task_id, project_id)
    assert run is not None
    assert store.claim_task_run(run.id)
    assert store.bind_task_run_session(run.id, session_id="terminal-session")
    assert store.mark_task_run_running(run.id)
    if session_status == SessionStatus.COMPLETED:
        workspace = TaskWorkspace(
            mode="shared_workspace",
            workspace_path="/root/task-runs",
            serial_reason="daemon_runtime",
            project_workspace_path="/root/task-runs",
        )
        assert store.update_task_run_workspace(
            run.id,
            execution_json=workspace.to_json(),
        )
    resumed: list[int] = []

    class FakeEngine:
        runner = _business_runner(store)
        session_manager = SimpleNamespace(
            index=SimpleNamespace(
                get=lambda _session_id: SimpleNamespace(status=session_status),
                update_status=lambda *_args: None,
            )
        )

        @staticmethod
        async def stop_all_background_tasks(_session_id: str) -> None:
            return None

    async def no_op_async(*_args: object, **_kwargs: object) -> None:
        return None

    async def record_resume(**kwargs: object) -> None:
        resumed.append(kwargs["run"].id)

    monkeypatch.setattr(
        task_run_routes,
        "get_agent_board_store",
        lambda: store,
    )
    monkeypatch.setattr(task_run_routes, "get_engine", FakeEngine)
    monkeypatch.setattr(
        task_run_routes,
        "_cleanup_orphan_workspaces",
        lambda: _async_value(0),
    )
    monkeypatch.setattr(
        task_run_routes,
        "project_runtime",
        lambda *_args: _runtime_value(
            ProjectRuntime(
                runtime_type="daemon",
                home_path="/root",
                host_home=None,
            )
        ),
    )
    monkeypatch.setattr(
        task_run_routes,
        "_start_run_background",
        record_resume,
    )
    monkeypatch.setattr(
        task_run_routes,
        "sync_task_runtime_events",
        lambda _task: None,
    )
    monkeypatch.setattr(
        task_run_routes,
        "emit_board_task_changed",
        no_op_async,
    )
    monkeypatch.setattr(
        task_run_routes,
        "notify_origin_session",
        no_op_async,
    )

    result = await task_run_routes.recover_task_runs()
    await asyncio.sleep(0)

    recovered = store.get_task_run(run.id)
    assert recovered is not None
    assert recovered.state == expected_run_state
    assert result["reconciled"] == 1
    assert result["resumed"] == 0
    assert resumed == []


@pytest.mark.asyncio
async def test_recovery_isolates_unavailable_project_runtime(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store, first_project_id, first_task_id = _task_store(tmp_path)
    second_project = store.create(
        user_id="u1",
        name="Available",
        description="",
        workspace_path="/root/available",
        create_mode="blank",
    )
    second_task = store.create_task(
        second_project.id,
        title="后续任务",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="agent",
        assignee_name="default",
        origin_session_id="origin-session",
    )

    def make_running(
        task_id: int,
        project_id: int,
        session_id: str,
    ) -> None:
        run = store.create_task_run(task_id, project_id)
        assert run is not None
        assert store.claim_task_run(run.id)
        assert store.bind_task_run_session(run.id, session_id=session_id)
        assert store.mark_task_run_running(run.id)

    make_running(first_task_id, first_project_id, "offline-session")
    make_running(second_task.id, second_project.id, "available-session")
    resumed: list[int] = []

    class FakeEngine:
        runner = _business_runner(store)
        session_manager = SimpleNamespace(
            index=SimpleNamespace(
                get=lambda _session_id: SimpleNamespace(
                    status=SessionStatus.RUNNING
                )
            )
        )

    async def runtime_for_project(project_id: int, _user_id: str) -> ProjectRuntime:
        if project_id == first_project_id:
            raise RuntimeError("daemon offline")
        return ProjectRuntime(
            runtime_type="sandbox",
            home_path="/root",
            host_home=tmp_path,
        )

    async def record_resume(**kwargs: object) -> None:
        resumed.append(kwargs["run"].project_id)

    monkeypatch.setattr(
        task_run_routes,
        "get_agent_board_store",
        lambda: store,
    )
    monkeypatch.setattr(task_run_routes, "get_engine", FakeEngine)
    monkeypatch.setattr(
        task_run_routes,
        "get_background_sessions",
        lambda: {},
    )
    monkeypatch.setattr(
        task_run_routes,
        "_cleanup_orphan_workspaces",
        lambda: _async_value(0),
    )
    monkeypatch.setattr(
        task_run_routes,
        "project_runtime",
        runtime_for_project,
    )
    monkeypatch.setattr(
        task_run_routes,
        "_start_run_background",
        record_resume,
    )

    result = await task_run_routes.recover_task_runs()

    assert result["deferred"] == 0
    assert result["resumed"] == 0
    assert result["reconciled"] == 2
    assert resumed == []


@pytest.mark.asyncio
async def test_queued_recovery_checks_daemon_before_scheduling(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = AgentBoardStore(tmp_path / "queued-daemons.db")
    first_project = store.create(
        user_id="u1",
        name="Daemon A",
        description="",
        workspace_path="/workspace/a",
        create_mode="local",
        runtime_type="daemon",
        daemon_id="daemon-a",
    )
    second_project = store.create(
        user_id="u1",
        name="Daemon B",
        description="",
        workspace_path="/workspace/b",
        create_mode="local",
        runtime_type="daemon",
        daemon_id="daemon-b",
    )
    runs = []
    for project in (first_project, second_project):
        task = store.create_task(
            project.id,
            title=project.name,
            status=AgentBoardTaskStatus.TODO,
            assignee_type="agent",
            assignee_name="default",
            origin_session_id="origin-session",
        )
        run = store.create_task_run(task.id, project.id)
        assert run is not None
        runs.append(run)
    daemon_a_online = False
    scheduled: list[int] = []
    cleanup_calls = 0

    async def count_cleanup() -> int:
        nonlocal cleanup_calls
        cleanup_calls += 1
        return 0

    async def runtime_for_project(project_id: int, _user_id: str) -> ProjectRuntime:
        if project_id == first_project.id and not daemon_a_online:
            raise RuntimeError("daemon A offline")
        return ProjectRuntime(
            runtime_type="daemon",
            home_path="/workspace",
            daemon_id=(
                "daemon-a"
                if project_id == first_project.id
                else "daemon-b"
            ),
        )

    monkeypatch.setattr(
        task_run_routes,
        "get_agent_board_store",
        lambda: store,
    )
    monkeypatch.setattr(
        task_run_routes,
        "_cleanup_orphan_workspaces",
        lambda: count_cleanup(),
    )
    monkeypatch.setattr(
        task_run_routes,
        "project_runtime",
        runtime_for_project,
    )
    monkeypatch.setattr(
        task_run_routes,
        "schedule_task_run",
        lambda run: scheduled.append(run.id),
    )

    startup_result = await task_run_routes.recover_task_runs()
    assert startup_result["deferred"] == 1
    assert scheduled == [runs[1].id]
    assert store.get_task_run(runs[0].id).state == AgentBoardTaskRunState.QUEUED

    daemon_a_online = True
    scheduled.clear()
    reconnect_result = await task_run_routes.recover_task_runs(
        daemon_id="daemon-a"
    )
    assert reconnect_result["scheduled"] == 1
    assert scheduled == [runs[0].id]
    assert cleanup_calls == 1


@pytest.mark.asyncio
async def test_daemon_reconnect_retries_its_deferred_runs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    recovered: list[str | None] = []

    async def fake_recover(*, daemon_id: str | None = None) -> dict[str, int]:
        recovered.append(daemon_id)
        return {
            "scheduled": 0,
            "resumed": 1,
            "stopped": 0,
            "reconciled": 0,
            "deferred": 0,
            "cleaned": 0,
        }

    monkeypatch.setattr(
        task_run_routes,
        "recover_task_runs",
        fake_recover,
    )

    await socketio_daemon._recover_daemon_task_runs("daemon-1")

    assert recovered == ["daemon-1"]


async def _async_value(value: int) -> int:
    return value


@pytest.mark.asyncio
async def test_each_execution_generation_gets_a_fresh_session(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store, project_id, task_id = _task_store(tmp_path)
    created_sessions: list[str] = []
    started_sessions: list[str] = []

    class FakeSessionManager:
        @staticmethod
        def clear_standalone_workspace_path(_session_id: str) -> None:
            return None

    class FakeEngine:
        runner = _business_runner(store)
        session_manager = FakeSessionManager()

        @staticmethod
        async def ensure_user_home_async(_user_id: str) -> Path:
            return tmp_path

        @staticmethod
        def create_session(**_kwargs: object) -> str:
            session_id = f"task-session-{len(created_sessions) + 1}"
            created_sessions.append(session_id)
            return session_id

        @staticmethod
        async def delete_session_async(_session_id: str) -> None:
            return None

    async def fake_start_run_background(**kwargs: object) -> None:
        started_sessions.append(kwargs["run"].session_id)

    async def no_op_emit(*_args: object, **_kwargs: object) -> None:
        return None

    monkeypatch.setattr(
        task_run_routes,
        "get_agent_board_store",
        lambda: store,
    )
    monkeypatch.setattr(
        task_run_routes,
        "get_engine",
        lambda: FakeEngine(),
    )
    monkeypatch.setattr(
        task_run_routes,
        "project_runtime",
        lambda *_args: _runtime_value(
            ProjectRuntime(
                runtime_type="sandbox",
                home_path="/root",
                host_home=tmp_path,
            )
        ),
    )
    monkeypatch.setattr(
        task_run_routes,
        "bind_session_runtime_record",
        lambda *_args: None,
    )
    monkeypatch.setattr(
        task_run_routes,
        "resolve_bootstrap_model",
        lambda _user_id: None,
    )
    monkeypatch.setattr(
        task_run_routes,
        "emit_board_task_changed",
        no_op_emit,
    )
    monkeypatch.setattr(
        task_run_routes,
        "_start_run_background",
        fake_start_run_background,
    )

    first = store.create_task_run(task_id, project_id)
    assert first is not None
    await task_run_routes._dispatch_task_run(first.id)
    first_bound = store.get_task_run(first.id)
    assert first_bound is not None
    assert first_bound.session_id == "task-session-1"
    assert store.get_task(task_id, project_id).status == AgentBoardTaskStatus.TODO
    assert store.finish_task_run(
        first.id,
        state=AgentBoardTaskRunState.FAILED,
    )

    second = store.create_task_run(task_id, project_id, instruction="返工")
    assert second is not None
    await task_run_routes._dispatch_task_run(second.id)

    assert created_sessions == ["task-session-1", "task-session-2"]
    assert started_sessions == ["task-session-1", "task-session-2"]


@pytest.mark.asyncio
@pytest.mark.parametrize("capacity_exhausted", [False, True], ids=["overlap", "capacity"])
async def test_shared_workspace_runs_can_overlap(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capacity_exhausted: bool,
) -> None:
    """Shared-directory tasks can overlap and still clean up their processes."""
    store, project_id, task_id = _task_store(tmp_path)
    second_task = store.create_task(
        project_id,
        title="实现列表页",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="agent",
        assignee_name="default",
        solution_id="app-dev",
        biz_role_id="default",
        origin_session_id="origin-session",
    )
    runtime = ProjectRuntime(
        runtime_type="local",
        home_path=str(tmp_path),
        host_home=tmp_path,
    )

    active = 0
    max_active = 0
    both_running = asyncio.Event()
    events: list[str] = []

    class FakeEngine:
        runner = _business_runner(store)
        @staticmethod
        def rebind_session_workspace(_session_id: str) -> None:
            return None

        @staticmethod
        async def _chat(
            session_id: str, *_args: object, **_kwargs: object
        ) -> SimpleNamespace:
            nonlocal active, max_active
            if capacity_exhausted:
                from blade_agent.host.sessions.activity_lease import SessionCapacityError
                raise SessionCapacityError(1)
            assert _kwargs["start_reason"] == "background"
            assert _kwargs["run_owner"].startswith("board:")
            assert _kwargs["run_id"]
            assert _kwargs["event_handler"] is None
            active += 1
            events.append(f"chat:{session_id}")
            max_active = max(max_active, active)
            if active == 2:
                both_running.set()
            await both_running.wait()
            active -= 1
            return SimpleNamespace(
                structured_result={},
                finish_reason="terminal_tool",
                status="completed",
            )

        @staticmethod
        async def stop_all_background_tasks(session_id: str) -> None:
            events.append(f"bg_stop:{session_id}")

    async def fake_load_run_workspace(*_args: object, **_kwargs: object):
        events.append("prepare")
        return TaskWorkspace(
            "shared_workspace",
            "/root/task-runs",
            "non_git",
            "/root/task-runs",
        )

    async def async_no_op(*_args: object, **_kwargs: object) -> None:
        return None

    monkeypatch.setattr(task_run_routes, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(task_run_routes, "get_engine", lambda: FakeEngine)
    background_sessions: dict[str, asyncio.Task] = {}
    monkeypatch.setattr(
        task_run_routes,
        "get_background_sessions",
        lambda: background_sessions,
    )
    monkeypatch.setattr(
        task_run_routes, "_load_run_workspace", fake_load_run_workspace
    )
    monkeypatch.setattr(task_run_routes, "_settle_successful_run", async_no_op)

    runs = []
    for index, current_task_id in enumerate([task_id, second_task.id]):
        run = store.create_task_run(current_task_id, project_id)
        assert run is not None
        assert store.claim_task_run(run.id) is not None
        run = store.bind_task_run_session(
            run.id, session_id=f"parallel-session-{index}"
        )
        assert run is not None
        current_task = store.get_task(current_task_id, project_id)
        assert current_task is not None
        await task_run_routes._start_run_background(
            task=current_task,
            run=run,
            runtime=runtime,
            initialize_solution=False,
        )
        runs.append(run)

    await asyncio.wait_for(asyncio.gather(*background_sessions.values()), timeout=5)

    if capacity_exhausted:
        # Runner admission now owns capacity; business preparation can precede
        # rejection, but every rejected run is failed and cleaned up.
        assert events.count("prepare") == 2
        assert not any(event.startswith("chat:") for event in events)
        assert max_active == 0
        assert all(store.get_task_run(run.id).state == AgentBoardTaskRunState.FAILED for run in runs)
        return
    assert max_active == 2
    for index in range(2):
        session_id = f"parallel-session-{index}"
        assert events.index(f"chat:{session_id}") < events.index(f"bg_stop:{session_id}")


@pytest.mark.asyncio
async def test_starting_business_row_without_waiter_is_failed_not_requeued(tmp_path, monkeypatch):
    store, project_id, task_id = _task_store(tmp_path)
    run = store.create_task_run(task_id, project_id)
    store.claim_task_run(run.id)
    engine = SimpleNamespace(runner=_business_runner(store))
    monkeypatch.setattr(task_run_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(task_run_routes, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(task_run_routes, "get_background_sessions", lambda: {})
    monkeypatch.setattr(task_run_routes, "_cleanup_orphan_workspaces", AsyncMock(return_value=0))
    monkeypatch.setattr(task_run_routes, "_task_run_owned_by_current_service", lambda run: True)
    restart = AsyncMock()
    monkeypatch.setattr(task_run_routes, "_start_run_background", restart)
    result = await task_run_routes.recover_task_runs()
    assert result["reconciled"] == 1
    assert result["scheduled"] == result["resumed"] == 0
    assert store.get_task_run(run.id).state == AgentBoardTaskRunState.FAILED
    restart.assert_not_called()
