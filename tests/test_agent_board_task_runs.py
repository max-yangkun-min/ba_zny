from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
import sqlalchemy as sa
from unittest.mock import AsyncMock, Mock

from blade_agent.host.agent_board import store as agent_board_store_module
from blade_agent.host.agent_board.models import (
    AgentBoardRunCleanupState,
    AgentBoardTaskRun,
    AgentBoardTaskRunState,
    AgentBoardTaskStatus,
)
from blade_agent.host.agent_board.store import AgentBoardStore
from blade_agent.host.agent_board.task_workspace import TaskWorkspace
from blade_agent.host.sessions import SessionStatus
from blade_agent.host.sessions.index import SessionIndex
from blade_agent.host.sessions.chat_groups import ChatGroupStore
from blade_agent.host.runner_port import RunTicket
from blade_agent.server.routes import _agent_board_task_runs as task_run_routes
from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime


def _business_runner(store):
    engine = store._sessionmaker.kw["bind"]
    with engine.begin() as conn:
        conn.execute(sa.text("CREATE TABLE IF NOT EXISTS session_run_waiters(session_id TEXT,run_id TEXT,owner TEXT,state TEXT DEFAULT 'waiting',PRIMARY KEY(session_id,run_id))"))
    return SimpleNamespace(
        db=engine, stop=AsyncMock(),
        history_path=lambda sid: Path(engine.url.database).parent / f"{sid}.jsonl",
    )


def _register_waiter(runner, run, run_id="owned-run"):
    ticket = RunTicket(run.session_id, run_id)
    with runner.db.begin() as conn:
        conn.execute(sa.text(
            "INSERT INTO session_run_waiters VALUES(:sid,:rid,:owner,'waiting')"
        ), {"sid": ticket.session_id, "rid": ticket.run_id, "owner": f"board:{run.id}"})
    return ticket


def _append_terminal(runner, ticket, status="interrupted"):
    with runner.history_path(ticket.session_id).open("a") as stream:
        stream.write(json.dumps({
            "kind": "run_end", "run_id": ticket.run_id,
            "status": status, "finish_reason": "stop",
        }) + "\n")


async def _eventually(predicate):
    async with asyncio.timeout(3):
        while not predicate():
            await asyncio.sleep(0.01)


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
            ProjectRuntime(home_path='/root', host_home=tmp_path)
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
async def test_queued_recovery_runs_on_connection_worker_without_session_owner(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store, project_id, task_id = _task_store(tmp_path)
    run = store.create_task_run(task_id, project_id)
    assert run is not None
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
        lambda item: scheduled.append(item.id),
    )
    monkeypatch.setattr(
        task_run_routes,
        "project_runtime",
        lambda *_args: _runtime_value(
            ProjectRuntime(home_path='/root', host_home=tmp_path)
        ),
    )
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18019")
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)
    remote_result = await task_run_routes.recover_task_runs()
    assert remote_result["scheduled"] == 0
    assert scheduled == []

    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "1")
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
    store.claim_task_run(run.id)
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

    async def publish(*_args: object, **_kwargs: object) -> None:
        events.append("publish-review")

    monkeypatch.setattr(
        task_run_routes,
        "cleanup_task_workspace",
        lambda *_args, **_kwargs: events.append("cleanup-workspace"),
    )
    monkeypatch.setattr(task_run_routes, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(task_run_routes, "get_engine", FakeEngine)
    monkeypatch.setattr(task_run_routes, "get_background_sessions", lambda: {})
    monkeypatch.setattr(task_run_routes, "emit_board_task_changed", publish)

    await task_run_routes._settle_successful_run(
        run,
        workspace=workspace,
        runtime=ProjectRuntime(home_path='/root', host_home=tmp_path),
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

    async def publish(*_args: object, **_kwargs: object) -> None:
        events.append("publish-review")

    monkeypatch.setattr(
        task_run_routes,
        "cleanup_task_workspace",
        lambda *_args, **_kwargs: events.append("cleanup-workspace"),
    )
    monkeypatch.setattr(task_run_routes, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(task_run_routes, "get_engine", FakeEngine)
    monkeypatch.setattr(task_run_routes, "get_background_sessions", lambda: {})
    monkeypatch.setattr(task_run_routes, "emit_board_task_changed", publish)

    await task_run_routes._settle_successful_run(
        run,
        workspace=workspace,
        runtime=ProjectRuntime(home_path='/root', host_home=tmp_path),
        engine=FakeEngine(),
    )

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
            ProjectRuntime(home_path='/root', host_home=None)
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
        stop_all_background_tasks = AsyncMock()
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
        return ProjectRuntime(home_path='/root', host_home=tmp_path)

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


async def _async_value(value: int) -> int:
    return value


@pytest.mark.asyncio
@pytest.mark.parametrize("initiator", ["ui", "sdk", "ui-group", "sdk-group", "missing-source", "unknown"])
async def test_each_execution_generation_gets_a_fresh_session(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    initiator: str,
) -> None:
    store, project_id, task_id = _task_store(tmp_path)
    index = SessionIndex(tmp_path)
    groups = ChatGroupStore(tmp_path)
    group = groups.create("u1", "应用工作空间", initiator="sdk" if initiator == "sdk-group" else "ui") if initiator.endswith("-group") else None
    if initiator != "missing-source":
        index.create("origin-session", "", user_id="u1", chat_group_id=group.id if group else None)
        index.record_initiator("origin-session", "ui" if group else initiator)
    expected_initiator = "unknown" if initiator in {"missing-source", "unknown"} else "sdk" if initiator.startswith("sdk") else "ui"
    created_sessions: list[str] = []
    started_sessions: list[str] = []

    class FakeSessionManager:
        @staticmethod
        def clear_standalone_workspace_path(_session_id: str) -> None:
            return None

    class FakeEngine:
        _chat_group_store = groups
        runner = _business_runner(store)
        session_manager = FakeSessionManager()
        session_manager.index = index

        @staticmethod
        async def ensure_user_home_async(_user_id: str) -> Path:
            return tmp_path

        @staticmethod
        def create_session(**_kwargs: object) -> str:
            session_id = f"task-session-{len(created_sessions) + 1}"
            created_sessions.append(session_id)
            index.create(session_id, "", user_id="u1")
            _kwargs["pre_init_hook"](session_id, tmp_path)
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
            ProjectRuntime(home_path='/root', host_home=tmp_path)
        ),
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

    monkeypatch.setattr(task_run_routes, "get_sandbox_port_pool", lambda: SimpleNamespace(ensure_user_block=lambda _user: None))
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
    assert [index.get(sid).initiator for sid in created_sessions] == [expected_initiator, expected_initiator]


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
    runtime = ProjectRuntime(home_path=str(tmp_path), host_home=tmp_path)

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
    async def enrich(workspace, **kwargs):
        return workspace

    monkeypatch.setattr(task_run_routes, "enrich_task_handoff", enrich)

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


@pytest.mark.asyncio
async def test_settled_cleanup_without_session_keeps_notifications(tmp_path, monkeypatch):
    store, project_id, task_id = _task_store(tmp_path)
    run = store.create_task_run(task_id, project_id)
    assert run is not None
    store.claim_task_run(run.id)
    store.finish_task_run(run.id, state=AgentBoardTaskRunState.FAILED)
    engine = SimpleNamespace(stop_all_background_tasks=AsyncMock())
    background = Mock(wraps={})
    monkeypatch.setattr(task_run_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(task_run_routes, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(task_run_routes, "get_background_sessions", lambda: background)

    complete = task_run_routes.board_run_after_settle(
        run.id, ticket=RunTicket("", "never-submitted"),
    )
    await complete()

    background.get.assert_called_once_with("")
    background.pop.assert_not_called()
    engine.stop_all_background_tasks.assert_not_awaited()
    task_run_routes.emit_board_task_changed.assert_awaited_once()
    task_run_routes.notify_origin_session.assert_awaited_once()


def _owned_board(tmp_path, monkeypatch):
    from blade_agent.server.runner_lifecycle import get_owned_run_settlements

    store, project_id, task_id = _task_store(tmp_path)
    run = store.create_task_run(task_id, project_id)
    store.claim_task_run(run.id)
    run = store.bind_task_run_session(run.id, session_id="owned-session")
    store.mark_task_run_running(run.id)
    runner = _business_runner(store)
    manager = get_owned_run_settlements(runner)
    manager.grace_seconds = 0.02
    manager.retry_seconds = 0.01
    engine = SimpleNamespace(
        runner=runner, stop_all_background_tasks=AsyncMock(),
        rebind_session_workspace=lambda sid: None,
        session_manager=SimpleNamespace(index=SimpleNamespace(
            get=lambda sid: SimpleNamespace(status=SessionStatus.COMPLETED),
        )),
    )
    background = {}
    monkeypatch.setattr(task_run_routes, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(task_run_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(task_run_routes, "get_background_sessions", lambda: background)
    monkeypatch.setattr(task_run_routes, "get_session_message_queue", lambda: SimpleNamespace(pause_if_active=AsyncMock()))
    monkeypatch.setattr(task_run_routes, "_task_run_owned_by_current_service", lambda run: True)
    monkeypatch.setattr(task_run_routes, "_cleanup_orphan_workspaces", AsyncMock(return_value=0))
    return SimpleNamespace(
        store=store, run=run, task=store.get_task(task_id, project_id),
        engine=engine, runner=runner, manager=manager, background=background,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("explicit_stop", [False, True])
async def test_board_owner_waits_for_terminal_before_cleanup_or_event(tmp_path, monkeypatch, explicit_stop):
    owned = _owned_board(tmp_path, monkeypatch)
    started = asyncio.Event()
    tickets = []

    async def chat(sid, message, **kwargs):
        tickets.append(_register_waiter(owned.runner, owned.run, kwargs["run_id"]))
        started.set()
        await asyncio.Event().wait()

    owned.engine._chat = chat
    monkeypatch.setattr(task_run_routes, "_load_run_workspace", AsyncMock(return_value=TaskWorkspace(
        "shared_workspace", "/root/task-runs", "non_git", "/root/task-runs",
    )))
    await task_run_routes._start_run_background(
        task=owned.task, run=owned.run,
        runtime=ProjectRuntime(home_path=str(tmp_path), host_home=tmp_path),
        initialize_solution=False,
    )
    background = owned.background[owned.run.session_id]
    await started.wait()
    task_run_routes.emit_board_task_changed.reset_mock()
    if explicit_stop:
        await task_run_routes.stop_task_run(owned.task, requester_session_id="origin-session")
    else:
        background.cancel()
        with pytest.raises(asyncio.CancelledError):
            await background
    ticket = tickets[0]
    # The local executor is the only party that knows why the run ended, so it
    # settles directly. What keeps that safe is the conditional update in
    # settle_board_run: whichever settler flips the row wins, the others update
    # zero rows and skip the side effects.
    expected_final = AgentBoardTaskRunState.STOPPED if explicit_stop else AgentBoardTaskRunState.FAILED
    await _eventually(lambda: owned.store.get_task_run(owned.run.id).state == expected_final)
    task_run_routes.emit_board_task_changed.assert_awaited_once()
    task_run_routes.notify_origin_session.assert_awaited_once()
    assert owned.run.session_id not in owned.background
    events = owned.store.list_task_events(owned.run.project_id, owned.run.task_id)
    assert len([event for event in events if event.kind in {"stopped", "run_failed"}]) == 1
    # A late second settlement is a no-op: the row is already terminal.
    await task_run_routes._settle_run(
        owned.run, expected_final, description="duplicate", ticket=ticket,
    )
    owned.engine.stop_all_background_tasks.assert_awaited_once()


@pytest.mark.asyncio
async def test_settlement_waits_while_the_executor_still_holds_the_lease(
    tmp_path, monkeypatch,
):
    """An observation error must not settle a run that is still writing.

    The board run row going terminal frees the task for another generation, so
    settling while the runner owns the session would let two executors write the
    same session at once.
    """
    owned = _owned_board(tmp_path, monkeypatch)
    ticket = _register_waiter(owned.runner, owned.run)

    async def still_running(**_kwargs) -> bool:
        return True

    monkeypatch.setattr(task_run_routes, "executor_still_running", still_running)
    result = await task_run_routes._settle_run(
        owned.run, AgentBoardTaskRunState.FAILED,
        description="智能体任务执行失败", error="observation failed", ticket=ticket,
    )
    assert result is False
    assert owned.store.get_task_run(owned.run.id).state == AgentBoardTaskRunState.RUNNING
    owned.engine.stop_all_background_tasks.assert_not_awaited()
    with owned.runner.db.connect() as conn:
        state = conn.execute(
            sa.text("SELECT state FROM session_run_waiters WHERE owner=:owner"),
            {"owner": f"board:{owned.run.id}"},
        ).scalar_one()
    # The waiter stays as it is: nothing was settled, so nothing was released.
    assert state == "waiting"


@pytest.mark.asyncio
async def test_blocked_settlement_waits_out_a_long_run(tmp_path, monkeypatch):
    """A long execution must not exhaust the wait.

    The lease TTL says how long a dead runner can look alive; it says nothing
    about how long a live run may take. An agent run outlasting any fixed retry
    budget would otherwise be abandoned unsettled, leaving its waiter in
    ``waiting`` so recovery defers it too.
    """
    owned = _owned_board(tmp_path, monkeypatch)
    ticket = _register_waiter(owned.runner, owned.run)
    checks = 0
    # Kept busy for far longer than the old 40-try budget (61 seconds of wall
    # clock) before the executor lets go.
    busy_checks = 400

    async def still_running(**_kwargs) -> bool:
        nonlocal checks
        checks += 1
        return checks <= busy_checks

    monkeypatch.setattr(task_run_routes, "executor_still_running", still_running)
    monkeypatch.setattr(task_run_routes, "_SETTLEMENT_CHECK_INTERVAL", 0)
    result = await task_run_routes._settle_run(
        owned.run, AgentBoardTaskRunState.FAILED,
        description="智能体任务执行失败", error="observation failed", ticket=ticket,
    )
    assert result is False
    for _ in range(200_000):
        if owned.store.get_task_run(owned.run.id).state == AgentBoardTaskRunState.FAILED:
            break
        await asyncio.sleep(0)
    assert checks > busy_checks
    assert owned.store.get_task_run(owned.run.id).state == AgentBoardTaskRunState.FAILED


@pytest.mark.asyncio
async def test_ticket_is_recovered_from_the_waiter_when_omitted(tmp_path, monkeypatch):
    """A caller without a ticket must not skip the executor check.

    ``stop_task_run`` settles again after cancelling its observer, without a
    ticket. Synthesising an empty run id there would bypass the check and mark the
    task stopped while the original runner is still writing the session.
    """
    owned = _owned_board(tmp_path, monkeypatch)
    _register_waiter(owned.runner, owned.run)
    seen: list[str] = []

    async def still_running(*, run_id, **_kwargs) -> bool:
        seen.append(run_id)
        return True

    monkeypatch.setattr(task_run_routes, "executor_still_running", still_running)
    result = await task_run_routes._settle_run(
        owned.run, AgentBoardTaskRunState.STOPPED, description="智能体任务已停止",
    )
    assert result is False
    # The run id came from the waiter, not from an empty synthesised ticket.
    assert seen == ["owned-run"]


@pytest.mark.asyncio
async def test_failed_attempt_stays_pending_and_keeps_the_dispatcher_alive(
    tmp_path, monkeypatch,
):
    """One failing attempt must not end the whole checker.

    The runs behind it in the loop have no other checker — their own callers
    already returned — so a raised exception would strand all of them.
    """
    owned = _owned_board(tmp_path, monkeypatch)
    ticket = _register_waiter(owned.runner, owned.run)
    attempts = 0
    orig = task_run_routes._settle_run

    async def flaky(*args, **kwargs):
        nonlocal attempts
        if ticket.run_id and attempts == 0:
            attempts += 1
            raise RuntimeError("database unavailable")
        return await orig(*args, **kwargs)

    async def never_running(**_kwargs) -> bool:
        return False

    monkeypatch.setattr(task_run_routes, "_settle_run", flaky)
    monkeypatch.setattr(task_run_routes, "executor_still_running", never_running)
    monkeypatch.setattr(task_run_routes, "_SETTLEMENT_CHECK_INTERVAL", 0)
    task_run_routes._schedule_settle_retry(
        owned.run, AgentBoardTaskRunState.FAILED, description="失败", error="",
        ticket=ticket, execution_json=None, after_settle=None,
    )
    for _ in range(200_000):
        if owned.store.get_task_run(owned.run.id).state == AgentBoardTaskRunState.FAILED:
            break
        await asyncio.sleep(0)
    assert attempts == 1
    assert task_run_routes._PENDING_SETTLEMENTS == {}
    assert owned.store.get_task_run(owned.run.id).state == AgentBoardTaskRunState.FAILED


@pytest.mark.asyncio
async def test_cleanup_is_retried_after_a_committed_settlement(tmp_path, monkeypatch):
    """A settlement that commits but whose cleanup raises must not be dropped.

    ``_settle_run`` returns False for that case as well, so without re-driving the
    cleanup from the settled row, ``cleaned_at``, the event and the workspace
    teardown would wait for a restart — or never happen once a newer generation
    owns the task.
    """
    owned = _owned_board(tmp_path, monkeypatch)
    ticket = _register_waiter(owned.runner, owned.run)
    cleanups: list[int] = []

    async def failing_settle(*_args, **_kwargs):
        # The row is already terminal when this returns False.
        with owned.runner.db.begin() as conn:
            conn.execute(sa.text(
                "UPDATE agent_board_task_run SET state='failed' WHERE id=:id"
            ), {"id": owned.run.id})
        return False

    def clean(run_id: int, **_kwargs):
        async def _do() -> None:
            cleanups.append(run_id)

        return _do

    monkeypatch.setattr(task_run_routes, "_settle_run", failing_settle)
    monkeypatch.setattr(task_run_routes, "board_run_after_settle", clean)

    async def never_running(**_kwargs) -> bool:
        return False

    monkeypatch.setattr(task_run_routes, "executor_still_running", never_running)
    monkeypatch.setattr(task_run_routes, "_SETTLEMENT_CHECK_INTERVAL", 0)
    task_run_routes._schedule_settle_retry(
        owned.run, AgentBoardTaskRunState.FAILED, description="失败", error="",
        ticket=ticket, execution_json=None, after_settle=None,
    )
    for _ in range(200_000):
        if cleanups:
            break
        await asyncio.sleep(0)
    # The cleanup ran even though the settlement did not report success.
    assert cleanups == [owned.run.id]


@pytest.mark.asyncio
async def test_a_replacement_pending_settlement_is_not_overwritten(
    tmp_path, monkeypatch,
):
    """A user stop that arrives mid-iteration must keep its own state.

    ``_schedule_settle_retry`` replaces the entry, so a dispatcher that captured
    the old object must not pop or settle it: the stale FAILED would win over the
    stop the user asked for.
    """
    owned = _owned_board(tmp_path, monkeypatch)
    ticket = _register_waiter(owned.runner, owned.run)
    settled: list[AgentBoardTaskRunState] = []
    calls = 0

    async def still_running(**_kwargs) -> bool:
        nonlocal calls
        calls += 1
        if calls == 1:
            # The user stops the task while this iteration is in its await: the
            # dispatcher has already read `pending`, and the replacement lands now.
            task_run_routes._schedule_settle_retry(
                owned.run, AgentBoardTaskRunState.STOPPED, description="已停止",
                error="", ticket=ticket, execution_json=None, after_settle=None,
            )
        # Executor gone, so the snapshot would settle on this tick if not
        # superseded by the stop above.
        return False

    async def record(_pending):
        settled.append(_pending.state)

    monkeypatch.setattr(task_run_routes, "executor_still_running", still_running)
    monkeypatch.setattr(task_run_routes, "_settle_and_clean", record)
    monkeypatch.setattr(task_run_routes, "_SETTLEMENT_CHECK_INTERVAL", 0)
    task_run_routes._schedule_settle_retry(
        owned.run, AgentBoardTaskRunState.FAILED, description="失败", error="",
        ticket=ticket, execution_json=None, after_settle=None,
    )
    for _ in range(200_000):
        if settled:
            break
        await asyncio.sleep(0)
    task_run_routes._PENDING_SETTLEMENTS.clear()
    # Only the user's stop settles; the stale FAILED was superseded, not applied.
    assert settled == [AgentBoardTaskRunState.STOPPED]


@pytest.mark.asyncio
async def test_settlement_releases_the_runner_waiter(tmp_path, monkeypatch):
    """A settled board run must not leave its waiter behind.

    The board no longer waits on the waiter row, but a row left at 'waiting' is
    exactly what startup recovery reads as "an interrupted owner": it would
    schedule a second settlement for a run that already finished.
    """
    owned = _owned_board(tmp_path, monkeypatch)
    ticket = _register_waiter(owned.runner, owned.run)
    result = await task_run_routes._settle_run(
        owned.run, AgentBoardTaskRunState.SUCCEEDED,
        description="智能体任务执行完成", ticket=ticket,
    )
    assert result is True
    with owned.runner.db.connect() as conn:
        state = conn.execute(
            sa.text("SELECT state FROM session_run_waiters WHERE session_id=:sid AND owner=:owner"),
            {"sid": ticket.session_id, "owner": f"board:{owned.run.id}"},
        ).scalar_one()
    assert state == "settled"


@pytest.mark.asyncio
async def test_container_stop_keeps_pending_runner_workspace_unsafe(tmp_path, monkeypatch):
    owned = _owned_board(tmp_path, monkeypatch)
    _register_waiter(owned.runner, owned.run)
    # Stopping and settling now happen in one pass: the executor reports the
    # outcome and the conditional update accepts it, so the teardown never sees
    # a run parked at "stopping" waiting for a waiter that may never settle.
    assert await task_run_routes.stop_container_board_work(owned.run.project_id, "origin-session") == (1, 0)
    assert owned.store.get_task_run(owned.run.id).state == AgentBoardTaskRunState.STOPPED
    owned.engine.stop_all_background_tasks.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("marker_state", ["waiting", "interrupted"])
async def test_board_startup_defers_registered_waiter_despite_completed_projection(tmp_path, monkeypatch, marker_state):
    owned = _owned_board(tmp_path, monkeypatch)
    ticket = _register_waiter(owned.runner, owned.run)
    with owned.runner.db.begin() as conn:
        conn.execute(sa.text("UPDATE session_run_waiters SET state=:state"), {"state": marker_state})
    _append_terminal(owned.runner, ticket, status="completed")
    result = await task_run_routes.recover_task_runs()
    assert result["deferred"] == 1
    assert result["reconciled"] == result["resumed"] == 0
    assert owned.store.get_task_run(owned.run.id).state == AgentBoardTaskRunState.RUNNING
    assert owned.manager.tasks == {}
    owned.engine.stop_all_background_tasks.assert_not_awaited()


@pytest.mark.asyncio
async def test_board_startup_settles_a_waiter_whose_executor_let_go(tmp_path, monkeypatch):
    """A settlement pending on a lease must survive a worker restart.

    The pending set is process-local, so a worker that exits while waiting leaves
    the run open with its waiter still ``waiting`` — and recovery defers exactly
    those. Without this, the run stays non-terminal until the whole service
    restarts, blocking the task from running again.
    """
    owned = _owned_board(tmp_path, monkeypatch)
    _register_waiter(owned.runner, owned.run)

    async def no_executor(**_kwargs) -> bool:
        return False

    # RunnerLifecycle.prepare() flips every waiting row before startup recovery.
    with owned.runner.db.begin() as conn:
        conn.execute(sa.text("UPDATE session_run_waiters SET state='interrupted'"))
    monkeypatch.setattr(task_run_routes, "executor_still_running", no_executor)
    monkeypatch.setattr(task_run_routes, "_runner_redis_or_none", lambda: object())
    result = await task_run_routes.recover_task_runs()
    assert result["deferred"] == 0
    assert result["reconciled"] == 1
    assert owned.store.get_task_run(owned.run.id).state == AgentBoardTaskRunState.FAILED


@pytest.mark.asyncio
async def test_board_success_defers_workspace_teardown_and_deduplicates_notifications(tmp_path, monkeypatch):
    owned = _owned_board(tmp_path, monkeypatch)
    ticket = _register_waiter(owned.runner, owned.run)
    workspace = TaskWorkspace("git_worktree", "/root/worktree", "", "/root/task-runs")
    cleanup = Mock()
    monkeypatch.setattr(task_run_routes, "cleanup_task_workspace", cleanup)
    result = await task_run_routes._settle_successful_run(
        owned.run, workspace=workspace,
        runtime=ProjectRuntime(home_path=str(tmp_path), host_home=tmp_path),
        engine=owned.engine, ticket=ticket,
    )
    assert result is True
    assert owned.store.get_task_run(owned.run.id).state == AgentBoardTaskRunState.SUCCEEDED
    owned.engine.stop_all_background_tasks.assert_awaited_once()
    cleanup.assert_called_once()
    task_run_routes.emit_board_task_changed.assert_awaited_once()
    task_run_routes.notify_origin_session.assert_awaited_once()
    assert not await task_run_routes._settle_successful_run(
        owned.run, workspace=workspace,
        runtime=ProjectRuntime(home_path=str(tmp_path), host_home=tmp_path),
        engine=owned.engine, ticket=ticket,
    )
    cleanup.assert_called_once()


@pytest.mark.asyncio
async def test_explicit_stop_cannot_bypass_startup_interrupted_waiter(tmp_path, monkeypatch):
    owned = _owned_board(tmp_path, monkeypatch)
    _register_waiter(owned.runner, owned.run)
    with owned.runner.db.begin() as conn:
        conn.execute(sa.text("UPDATE session_run_waiters SET state='interrupted'"))
    await task_run_routes.stop_task_run(owned.task, requester_session_id="origin-session")
    await _eventually(
        lambda: owned.store.get_task_run(owned.run.id).state == AgentBoardTaskRunState.STOPPED
    )
    owned.engine.stop_all_background_tasks.assert_awaited_once()
    task_run_routes.emit_board_task_changed.assert_awaited_once()


def _crashed_settled_board(tmp_path, monkeypatch, state=AgentBoardTaskRunState.SUCCEEDED):
    owned = _owned_board(tmp_path, monkeypatch)
    ticket = _register_waiter(owned.runner, owned.run)
    root = tmp_path / ".blade" / "worktrees" / "crashed-task"
    root.mkdir(parents=True)
    (root / "result.txt").write_text("finished work")
    workspace = TaskWorkspace(
        "git_worktree", str(root), "", "/root/task-runs", worktree_root=str(root),
    )
    owned.store.update_task_run_workspace(owned.run.id, execution_json=workspace.to_json())
    if state == AgentBoardTaskRunState.STOPPED:
        owned.store.fence_task_run_stop(owned.run.id)
    with owned.runner.db.begin() as conn:
        task_run_routes.settle_board_run(conn, owned.run.id, state=state, description="committed before crash")
        conn.execute(sa.text("UPDATE session_run_waiters SET state='settled'"))
    _append_terminal(owned.runner, ticket, "completed")
    monkeypatch.setattr(task_run_routes, "project_runtime", AsyncMock(return_value=ProjectRuntime(home_path=str(tmp_path), host_home=tmp_path)))
    owned.ticket, owned.root = ticket, root
    return owned


@pytest.mark.asyncio
@pytest.mark.parametrize("state", [
    AgentBoardTaskRunState.SUCCEEDED, AgentBoardTaskRunState.FAILED, AgentBoardTaskRunState.STOPPED,
])
async def test_startup_retries_settled_cleanup_and_publishes_once(tmp_path, monkeypatch, state):
    from blade_agent.host.sessions.image_migration import try_history_guard

    owned = _crashed_settled_board(tmp_path, monkeypatch, state)

    async def stop(sid):
        assert sid == owned.run.session_id
        with try_history_guard(owned.runner.history_path(sid)) as available:
            assert not available

    owned.engine.stop_all_background_tasks.side_effect = stop
    result = await task_run_routes.recover_task_runs()
    assert result["cleaned"] == 1
    assert result["resumed"] == result["reconciled"] == 0
    assert owned.root.exists() is (state != AgentBoardTaskRunState.SUCCEEDED)
    owned.engine.stop_all_background_tasks.assert_awaited_once()
    # The events are published exactly here, before the completion marker: a
    # recovered teardown is where a process that died mid-cleanup gets its side
    # effects out. Once, though — the second pass has nothing left to do.
    task_run_routes.emit_board_task_changed.assert_awaited_once()
    task_run_routes.notify_origin_session.assert_awaited_once()
    await task_run_routes.recover_task_runs()
    assert owned.root.exists() is (state != AgentBoardTaskRunState.SUCCEEDED)
    task_run_routes.emit_board_task_changed.assert_awaited_once()
    task_run_routes.notify_origin_session.assert_awaited_once()
    # Exactly one run-outcome event: the origin notification writes its own
    # claim marker beside it so a replay after a crash cannot notify twice.
    events = owned.store.list_task_events(owned.run.project_id, owned.run.task_id)
    assert len([e for e in events if e.kind.startswith("run_") or e.kind == "stopped"]) == 1


@pytest.mark.asyncio
async def test_startup_cleanup_skips_busy_writer_then_retries(tmp_path, monkeypatch):
    from blade_agent.host.sessions.image_migration import try_history_guard

    owned = _crashed_settled_board(tmp_path, monkeypatch)
    with try_history_guard(owned.runner.history_path(owned.run.session_id)) as acquired:
        assert acquired
        result = await task_run_routes.recover_task_runs()
    assert result["cleaned"] == 0
    assert owned.root.exists()
    owned.engine.stop_all_background_tasks.assert_not_awaited()
    result = await task_run_routes.recover_task_runs()
    assert result["cleaned"] == 1
    assert not owned.root.exists()


@pytest.mark.asyncio
async def test_recovered_cleanup_spares_a_session_that_moved_on(tmp_path, monkeypatch):
    """The gap #4479 recorded: recovery had no fence against a newer turn.

    The recovery path only knew the session id, so after a crash it could stop
    the background work of — and delete the worktree containing — a turn the user
    started *after* the crashed run. With the runner run id recorded it can tell
    that apart, and the cleanup is recorded as blocked rather than retried.
    """

    owned = _crashed_settled_board(tmp_path, monkeypatch)
    await asyncio.to_thread(
        owned.store.record_task_run_runner_id, owned.run.id, owned.ticket.run_id,
    )
    # A newer turn in the same session, ended after ours.
    with owned.runner.db.begin() as conn:
        conn.execute(sa.text(
            "CREATE TABLE IF NOT EXISTS session_run_terminals("
            "session_id TEXT, run_id TEXT, status TEXT, log_seq BIGINT) "
        ))
        conn.execute(sa.text(
            "INSERT INTO session_run_terminals(session_id,run_id,status,log_seq) "
            "VALUES('owned-session',:rid,'completed',10)"
        ), {"rid": owned.ticket.run_id})
        conn.execute(sa.text(
            "INSERT INTO session_run_terminals(session_id,run_id,status,log_seq) "
            "VALUES('owned-session','a-later-turn','completed',20)"
        ))
    result = await task_run_routes.recover_task_runs()
    assert result["cleaned"] == 0
    # Nothing destructive ran against the newer turn's work.
    owned.engine.stop_all_background_tasks.assert_not_awaited()
    assert owned.root.exists()
    finished = owned.store.get_task_run(owned.run.id)
    # Blocked, not pending: retrying on every startup would eventually delete it.
    assert finished.cleanup_state == AgentBoardRunCleanupState.BLOCKED
    assert finished.cleaned_at is None


@pytest.mark.asyncio
async def test_recovered_cleanup_runs_when_the_run_is_still_the_last_turn(
    tmp_path, monkeypatch,
):
    """The other half of the fence: no newer turn means clean up as before."""
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    await asyncio.to_thread(
        owned.store.record_task_run_runner_id, owned.run.id, owned.ticket.run_id,
    )
    with owned.runner.db.begin() as conn:
        conn.execute(sa.text(
            "CREATE TABLE IF NOT EXISTS session_run_terminals("
            "session_id TEXT, run_id TEXT, status TEXT, log_seq BIGINT) "
        ))
        conn.execute(sa.text(
            "INSERT INTO session_run_terminals(session_id,run_id,status,log_seq) "
            "VALUES('owned-session',:rid,'completed',10)"
        ), {"rid": owned.ticket.run_id})
    result = await task_run_routes.recover_task_runs()
    assert result["cleaned"] == 1
    assert not owned.root.exists()
    assert owned.store.get_task_run(owned.run.id).cleanup_state == AgentBoardRunCleanupState.DONE


@pytest.mark.asyncio
async def test_startup_retries_cleanup_that_died_midway(tmp_path, monkeypatch):
    """A row left RUNNING by a killed process is owed work, not work in progress.

    `cleaned_at IS NULL` could not tell these apart, so the scan either skipped a
    genuinely interrupted teardown or repeated one that was already running.
    """
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    claimed = await asyncio.to_thread(
        owned.store.claim_task_run_cleanup, owned.run.id, lease_seconds=180,
    )
    assert claimed is not None
    assert claimed[0].cleanup_state == AgentBoardRunCleanupState.RUNNING
    with owned.runner.db.begin() as conn:
        conn.execute(sa.text(
            "UPDATE agent_board_task_run SET cleanup_lease_until='2000-01-01T00:00:00+00:00' "
            "WHERE id=:id"
        ), {"id": owned.run.id})
    result = await task_run_routes.recover_task_runs()
    assert result["cleaned"] == 1
    assert not owned.root.exists()
    assert owned.store.get_task_run(owned.run.id).cleanup_state == AgentBoardRunCleanupState.DONE


@pytest.mark.asyncio
async def test_a_live_cleanup_claim_is_left_alone(tmp_path, monkeypatch):
    """Another process is mid-teardown; a scanner must not start a second one."""
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    await asyncio.to_thread(
        owned.store.claim_task_run_cleanup, owned.run.id, lease_seconds=180,
    )
    result = await task_run_routes.recover_task_runs()
    assert result["cleaned"] == 0
    owned.engine.stop_all_background_tasks.assert_not_awaited()
    assert owned.root.exists()


@pytest.mark.asyncio
async def test_completion_is_recorded_only_after_the_side_effects(tmp_path, monkeypatch):
    """The gap #4479 recorded: a failure after `cleaned_at` lost the effects.

    Recording completion first would leave a row the recovery scan skips, so a
    crash between the marker and the notification drops that event for good.
    """
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    order: list[str] = []

    async def publish(*_args, **_kwargs):
        order.append("published")

    async def notify(*_args, **_kwargs):
        order.append("notified")

    monkeypatch.setattr(task_run_routes, "emit_board_task_changed", publish)
    monkeypatch.setattr(task_run_routes, "notify_origin_session", notify)
    original = owned.store.mark_task_run_cleaned

    def mark(run_id, **kwargs):
        order.append("cleaned")
        return original(run_id, **kwargs)

    monkeypatch.setattr(owned.store, "mark_task_run_cleaned", mark)
    await task_run_routes.board_run_after_settle(owned.run.id, ticket=owned.ticket)()
    assert order == ["published", "notified", "cleaned"]


@pytest.mark.asyncio
async def test_a_failed_cleanup_is_handed_back_for_retry(tmp_path, monkeypatch):
    """The gap #4479 recorded: a live cleanup failure waited for a restart.

    The old scan only ran at startup, so a teardown that failed while the service
    was up left background work running until the next restart. It now goes back
    to pending, which is what the scan and the settlement dispatcher look for.
    """
    owned = _crashed_settled_board(tmp_path, monkeypatch)

    async def boom(_sid):
        raise RuntimeError("container is unreachable")

    owned.engine.stop_all_background_tasks.side_effect = boom
    assert await task_run_routes._cleanup_settled_task_runs() == 0
    run = owned.store.get_task_run(owned.run.id)
    # Retryable, not stuck in RUNNING until its lease expires and not BLOCKED.
    assert run.cleanup_state == AgentBoardRunCleanupState.PENDING
    assert run.cleanup_attempts == 1

    owned.engine.stop_all_background_tasks.side_effect = None
    owned.engine.stop_all_background_tasks = AsyncMock()
    monkeypatch.setattr(task_run_routes, "get_engine", lambda: owned.engine)
    assert await task_run_routes._cleanup_settled_task_runs() == 1
    assert owned.store.get_task_run(owned.run.id).cleanup_state == AgentBoardRunCleanupState.DONE


@pytest.mark.asyncio
async def test_live_cleanup_is_claimed_before_it_runs(tmp_path, monkeypatch):
    """The live path must claim too, or its BLOCKED lands on nothing.

    Without a claim the row is still `pending` when the fence trips, so the
    release matches no row: the run stays eligible for every later scan and only
    a repeated scan can notice. It also leaves the live teardown outside the
    cross-process claim.
    """
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    await asyncio.to_thread(
        owned.store.record_task_run_runner_id, owned.run.id, owned.ticket.run_id,
    )
    with owned.runner.db.begin() as conn:
        conn.execute(sa.text(
            "CREATE TABLE IF NOT EXISTS session_run_terminals("
            "session_id TEXT, run_id TEXT, status TEXT, log_seq BIGINT) "
        ))
        conn.execute(sa.text(
            "INSERT INTO session_run_terminals(session_id,run_id,status,log_seq) "
            "VALUES('owned-session',:rid,'completed',10)"
        ), {"rid": owned.ticket.run_id})
        conn.execute(sa.text(
            "INSERT INTO session_run_terminals(session_id,run_id,status,log_seq) "
            "VALUES('owned-session','a-later-turn','completed',20)"
        ))
    await task_run_routes.board_run_after_settle(owned.run.id, ticket=owned.ticket)()
    finished = owned.store.get_task_run(owned.run.id)
    assert finished.cleanup_state == AgentBoardRunCleanupState.BLOCKED
    assert owned.engine.stop_all_background_tasks.assert_not_awaited() is None
    assert owned.root.exists()


@pytest.mark.asyncio
async def test_a_failed_live_cleanup_hands_the_claim_back(tmp_path, monkeypatch):
    """Otherwise the row stays RUNNING with nothing to come back for it.

    The scan only runs at startup, so an exception escaping the live path with the
    claim still held would park the run until the next restart, long after the
    180-second lease stopped meaning anything.
    """
    owned = _crashed_settled_board(tmp_path, monkeypatch)

    async def boom(_sid):
        raise RuntimeError("container is unreachable")

    owned.engine.stop_all_background_tasks.side_effect = boom
    with pytest.raises(RuntimeError):
        await task_run_routes.board_run_after_settle(owned.run.id, ticket=owned.ticket)()
    run = owned.store.get_task_run(owned.run.id)
    assert run.cleanup_state == AgentBoardRunCleanupState.PENDING
    assert run.cleanup_lease_until is None


@pytest.mark.asyncio
async def test_a_superseded_generation_is_blocked_not_retried(tmp_path, monkeypatch):
    """A run that is no longer the active generation can never clean up.

    Leaving it pending means every future startup reclaims it and refuses again;
    leaving the claim RUNNING means the scan keeps reclaiming it until a lease
    expires over and over. Either way a teardown that can never happen is retried
    forever, so it is recorded as blocked instead.
    """
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    assert owned.store.create_task_run(
        owned.run.task_id, owned.run.project_id, reuse_execution=True,
    )
    await task_run_routes.board_run_after_settle(owned.run.id, ticket=owned.ticket)()
    run = owned.store.get_task_run(owned.run.id)
    assert run.cleanup_state == AgentBoardRunCleanupState.BLOCKED
    assert run.cleanup_lease_until is None
    # And the scan does not pick it up again.
    assert await task_run_routes._cleanup_settled_task_runs() == 0
    owned.engine.stop_all_background_tasks.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_publication_failure_hands_the_claim_back(tmp_path, monkeypatch):
    """Publishing is part of the attempt, so its failure releases the claim too.

    It runs after teardown, so without this the row would stay RUNNING until the
    next restart even though its lease long expired — and the scan only runs at
    startup.
    """
    owned = _crashed_settled_board(tmp_path, monkeypatch)

    async def boom(*_args, **_kwargs):
        raise RuntimeError("socket.io publish failed")

    monkeypatch.setattr(task_run_routes, "emit_board_task_changed", boom)
    with pytest.raises(RuntimeError):
        await task_run_routes.board_run_after_settle(owned.run.id, ticket=owned.ticket)()
    run = owned.store.get_task_run(owned.run.id)
    assert run.cleanup_state == AgentBoardRunCleanupState.PENDING
    assert run.cleanup_lease_until is None


@pytest.mark.asyncio
async def test_live_cleanup_steps_aside_when_a_scanner_holds_the_claim(
    tmp_path, monkeypatch,
):
    """Two workers must not tear down the same session at once.

    The scan only runs at startup, so for the live path to find the row claimed
    means a sibling already owns the teardown. Adopting that claim would let both
    run the stop and the workspace deletion concurrently.
    """
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    claimed = await asyncio.to_thread(
        owned.store.claim_task_run_cleanup, owned.run.id, lease_seconds=180,
    )
    assert claimed is not None
    await task_run_routes.board_run_after_settle(owned.run.id, ticket=owned.ticket)()
    owned.engine.stop_all_background_tasks.assert_not_awaited()
    assert owned.root.exists()
    # The other worker's claim is left exactly as it was.
    run = owned.store.get_task_run(owned.run.id)
    assert run.cleanup_state == AgentBoardRunCleanupState.RUNNING
    assert run.cleanup_lease_until == claimed[1]


@pytest.mark.asyncio
async def test_cleanup_waits_for_a_newer_turn_that_has_not_ended(tmp_path, monkeypatch):
    """A newer turn with no terminal row yet is invisible to the table.

    Between the two ends of that turn nothing is written to
    `session_run_terminals`, so comparing log_seq sees no newer run and would
    tear down the work it is writing. The lease is the only evidence left.
    """
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    await asyncio.to_thread(
        owned.store.record_task_run_runner_id, owned.run.id, owned.ticket.run_id,
    )

    async def busy(**_kwargs) -> bool:
        return True

    monkeypatch.setattr(
        task_run_routes, "executor_still_running", busy,
    )
    assert await task_run_routes._cleanup_settled_task_runs() == 0
    owned.engine.stop_all_background_tasks.assert_not_awaited()
    assert owned.root.exists()
    assert owned.store.get_task_run(owned.run.id).cleanup_state == AgentBoardRunCleanupState.BLOCKED


@pytest.mark.asyncio
async def test_origin_notification_is_sent_at_most_once(tmp_path, monkeypatch):
    """Replaying the side effects must not start a second turn for the user.

    `notify_origin_session` has no idempotency of its own: it appends a message
    or starts a run in the origin session. The durable marker is what makes a
    replay after a crash safe.
    """
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    task_run_routes.notify_origin_session.reset_mock()
    await task_run_routes._cleanup_settled_task_runs()
    assert task_run_routes.notify_origin_session.await_count == 1
    # Drive the effects again directly: this is what a replay after a crash looks
    # like, and the marker is the only thing that stops the second turn.
    await task_run_routes._publish_settled_run_effects(owned.store.get_task_run(owned.run.id))
    assert task_run_routes.notify_origin_session.await_count == 1


@pytest.mark.asyncio
async def test_a_failed_origin_notification_can_be_retried(tmp_path, monkeypatch):
    """The marker must not outlive a notification that never happened."""
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    calls = 0

    async def flaky(*_args, **_kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("origin session is busy")

    monkeypatch.setattr(task_run_routes, "notify_origin_session", flaky)
    assert await task_run_routes._cleanup_settled_task_runs() == 0
    run = owned.store.get_task_run(owned.run.id)
    assert run.cleanup_state == AgentBoardRunCleanupState.PENDING
    assert await task_run_routes._cleanup_settled_task_runs() == 1
    assert calls == 2


@pytest.mark.asyncio
async def test_a_failed_cleanup_is_retried_without_a_restart(tmp_path, monkeypatch):
    """Handing the row back to pending is useless if nothing looks at it again.

    The scan's only other caller is startup recovery, so a transient failure
    during a running service would wait for a restart.
    """
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    attempts = 0

    async def flaky(_sid):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise RuntimeError("stop timed out")

    owned.engine.stop_all_background_tasks.side_effect = flaky
    monkeypatch.setattr(task_run_routes, "_CLEANUP_RETRY_DELAYS", (0,))
    assert await task_run_routes._cleanup_settled_task_runs() == 0
    assert owned.store.get_task_run(owned.run.id).cleanup_state == AgentBoardRunCleanupState.PENDING
    for _ in range(200_000):
        if owned.store.get_task_run(owned.run.id).cleanup_state == AgentBoardRunCleanupState.DONE:
            break
        await asyncio.sleep(0)
    assert owned.store.get_task_run(owned.run.id).cleanup_state == AgentBoardRunCleanupState.DONE


@pytest.mark.asyncio
async def test_a_crash_before_the_notification_does_not_drop_it(tmp_path, monkeypatch):
    """The started marker must not be mistaken for delivery.

    A process can die after taking the marker and before the turn is accepted.
    Treating that as "already notified" would lose the notification for good.
    """
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    store = owned.store
    # A previous attempt claimed the marker and then died.
    await asyncio.to_thread(
        store.claim_task_event,
        project_id=owned.run.project_id, task_id=owned.run.task_id,
        session_id=owned.run.session_id, source_id=f"origin_notify_started:{owned.run.id}",
        kind="origin_notify_started", description="正在通知发起会话",
    )
    task_run_routes.notify_origin_session.reset_mock()
    await task_run_routes._publish_settled_run_effects(store.get_task_run(owned.run.id))
    # Not sent twice by this attempt, but not silently skipped either: the
    # stale "started" marker must not be read as delivery, so the row is still
    # owed the notification and the attempt clears it for the next one.
    assert not store.task_event_exists(
        task_id=owned.run.task_id, session_id=owned.run.session_id,
        source_id=f"origin_notified:{owned.run.id}",
    )
    assert not store.task_event_exists(
        task_id=owned.run.task_id, session_id=owned.run.session_id,
        source_id=f"origin_notify_started:{owned.run.id}",
    )


@pytest.mark.asyncio
async def test_a_delivered_notification_is_not_repeated(tmp_path, monkeypatch):
    """Once the turn is accepted, a replay must not start a second one."""
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    store = owned.store
    await task_run_routes._publish_settled_run_effects(store.get_task_run(owned.run.id))
    task_run_routes.notify_origin_session.reset_mock()
    await task_run_routes._publish_settled_run_effects(store.get_task_run(owned.run.id))
    task_run_routes.notify_origin_session.assert_not_awaited()


@pytest.mark.asyncio
async def test_recovered_cleanup_publishes_effects_it_never_published(
    tmp_path, monkeypatch,
):
    """The gap #4479 recorded: a crash after teardown but before the side effects.

    The row stays pending as intended, but if the recovered path only tears down
    and marks done, the event and the notification are lost for good — moving the
    completion marker after the effects is what makes replaying them useful.
    """
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    task_run_routes.emit_board_task_changed.reset_mock()
    task_run_routes.notify_origin_session.reset_mock()
    assert await task_run_routes._cleanup_settled_task_runs() == 1
    task_run_routes.emit_board_task_changed.assert_awaited_once()
    task_run_routes.notify_origin_session.assert_awaited_once()
    assert owned.store.get_task_run(owned.run.id).cleanup_state == AgentBoardRunCleanupState.DONE


@pytest.mark.asyncio
@pytest.mark.parametrize("newer_work", ["session", "generation"])
async def test_old_cleanup_preserves_newer_work(tmp_path, monkeypatch, newer_work):
    owned = _crashed_settled_board(tmp_path, monkeypatch)
    if newer_work == "session":
        # A later turn in the same session. The fence no longer reads the history
        # tail: what protects the newer work is that a run whose teardown was
        # already recorded is never picked up again, and that the row must still
        # be the task's active generation.
        await asyncio.to_thread(owned.store.mark_task_run_cleaned, owned.run.id)
    else:
        assert owned.store.create_task_run(owned.run.task_id, owned.run.project_id, reuse_execution=True)
    callback = task_run_routes.board_run_after_settle(owned.run.id, ticket=owned.ticket)
    await callback()
    assert await task_run_routes._cleanup_settled_task_runs() == 0
    owned.engine.stop_all_background_tasks.assert_not_awaited()
    assert owned.root.exists()
    task_run_routes.emit_board_task_changed.assert_not_awaited()
    task_run_routes.notify_origin_session.assert_not_awaited()


@pytest.mark.asyncio
async def test_container_and_startup_skip_pending_post_commit_cleanup(tmp_path, monkeypatch):
    owned = _owned_board(tmp_path, monkeypatch)
    ticket = _register_waiter(owned.runner, owned.run)
    _append_terminal(owned.runner, ticket)
    entered, release = asyncio.Event(), asyncio.Event()

    async def stop(sid):
        entered.set()
        await release.wait()

    owned.engine.stop_all_background_tasks.side_effect = stop
    # The stop request now waits for the cleanup it triggered, and that cleanup is
    # deliberately blocked here, so the request has to be driven as a task: the
    # point of the case is what the container teardown and the retry scan do while
    # a teardown is already running.
    stopping = asyncio.create_task(
        task_run_routes.stop_task_run(owned.task, requester_session_id="origin-session")
    )
    await entered.wait()
    # A teardown for this session is in flight, so neither the container stop nor
    # the retry scan may start a second one.
    assert await task_run_routes.stop_container_board_work(owned.run.project_id, "origin-session") == (0, 1)
    assert await task_run_routes._cleanup_settled_task_runs() == 0
    owned.engine.stop_all_background_tasks.assert_awaited_once()
    release.set()
    await asyncio.gather(stopping, return_exceptions=True)
    assert owned.store.get_task_run(owned.run.id).state == AgentBoardTaskRunState.STOPPED
    release.set()
    await _eventually(lambda: not owned.manager.tasks)
    assert await task_run_routes.stop_container_board_work(owned.run.project_id, "origin-session") == (0, 0)


@pytest.mark.asyncio
async def test_board_cleanup_keeps_writer_guard_until_cancelled_io_finishes(tmp_path, monkeypatch):
    import threading
    from blade_agent.host.sessions.image_migration import try_history_guard

    owned = _crashed_settled_board(tmp_path, monkeypatch)
    entered, release = threading.Event(), threading.Event()

    def blocking_cleanup():
        entered.set()
        assert release.wait(3)

    async def cleanup():
        await asyncio.to_thread(blocking_cleanup)

    task = asyncio.create_task(task_run_routes._guarded_board_cleanup(owned.run, owned.ticket, cleanup))
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        task.cancel()
        await asyncio.sleep(0.02)
        assert not task.done()
        with try_history_guard(owned.runner.history_path(owned.run.session_id)) as available:
            assert not available
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    with try_history_guard(owned.runner.history_path(owned.run.session_id)) as available:
        assert available


@pytest.mark.asyncio
async def test_startup_cleans_definite_non_delivery_without_terminal_record(tmp_path, monkeypatch):
    owned = _crashed_settled_board(tmp_path, monkeypatch, AgentBoardTaskRunState.FAILED)
    owned.runner.history_path(owned.run.session_id).unlink()
    result = await task_run_routes.recover_task_runs()
    assert result["cleaned"] == 1
    owned.engine.stop_all_background_tasks.assert_awaited_once_with(owned.run.session_id)
    assert owned.root.exists()
    # The teardown completes here, so this is where the event goes out — the
    # completion marker is written after it, not before.
    task_run_routes.emit_board_task_changed.assert_awaited_once()
    task_run_routes.notify_origin_session.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["create", "update"])
async def test_cancelled_route_finishes_persistence_and_schedules_queued_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    import threading

    from blade_agent.server.routes import agent_board as routes

    store, project_id, task_id = _task_store(tmp_path)
    store.update_task(task_id, project_id, assignee_type="user", assignee_user_id="u1")
    loop = asyncio.get_running_loop()
    entered = asyncio.Event()
    release = threading.Event()
    scheduled = []
    method_name = "create_task" if operation == "create" else "update_task"
    persist = getattr(store, method_name)

    def blocked_write(*args, **kwargs):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(5), "test did not release worker"
        return persist(*args, **kwargs)

    def schedule(task):
        assert asyncio.get_running_loop() is loop
        run = store.get_active_task_run(task.id, project_id)
        assert run is not None and run.state == AgentBoardTaskRunState.QUEUED
        scheduled.append(task.id)
        return task, run

    monkeypatch.setattr(store, method_name, blocked_write)
    monkeypatch.setattr(routes, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(routes, "_require_linked_project_session", lambda *_: None)
    monkeypatch.setattr(routes, "_require_task_update_actor", lambda *_: None)
    monkeypatch.setattr(routes, "_proxy_to_session_owner", AsyncMock(return_value=None))
    monkeypatch.setattr(routes, "_task_payload", lambda task: {"id": task.id})
    monkeypatch.setattr(routes, "_ensure_board_task_skill_credentials", AsyncMock())
    monkeypatch.setattr(routes, "schedule_queued_task_run", schedule)
    monkeypatch.setattr(routes, "emit_board_task_changed", AsyncMock())
    auth = SimpleNamespace(user_id="u1", token="")
    if operation == "create":
        request = routes.CreateBoardTaskRequest(title="创建任务", assignee_type="agent")
        call = routes.create_board_task(project_id, request, None, auth)
    else:
        request = routes.UpdateBoardTaskRequest(assignee_type="agent")
        call = routes.update_board_task(project_id, task_id, request, None, auth)
    caller = asyncio.create_task(call)
    try:
        await asyncio.wait_for(entered.wait(), 2)
        caller.cancel()
    finally:
        release.set()
    result = await asyncio.wait_for(caller, 2)
    assert scheduled == [result["id"]]
