from __future__ import annotations

import asyncio
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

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
from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime
from blade_agent.services.sandbox_port_pool import (
    DEFAULT_USER_BLOCK_SIZE,
    HOST_PORT_END,
    HOST_PORT_START,
    PortBinding,
    SandboxPortPoolExhausted,
)
from auth_test_utils import get_current_auth_harness


def _sandbox_runtime() -> ProjectRuntime:
    return ProjectRuntime(
        runtime_type="sandbox",
        home_path="/root",
        host_home=Path("/tmp"),
    )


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
        workspace_path="/root/task-auto-run",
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

        def get_for_user(
            self, project_id: int, user_id: str
        ) -> AgentBoardProject | None:
            assert project_id == project.id
            assert user_id == "u1"
            return project

        def update_task(
            self, task_id: int, project_id: int, **updates: object
        ) -> AgentBoardTask:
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

    class FakeSessionManager:
        def clear_standalone_workspace_path(self, _session_id: str) -> None:
            calls.append(("clear_workspace", _session_id))

    class FakeEngine:
        session_manager = FakeSessionManager()

        def create_session(self, **kwargs: object) -> str:
            calls.append(("create_session", kwargs))
            hook = kwargs["pre_workspace_hook"]
            assert callable(hook)
            hook("session-auto", Path("/unused"))
            return "session-auto"

    fake_store = FakeStore()

    async def fake_emit_board_task_changed(
        _project_id: int, _task: AgentBoardTask, _action: str
    ) -> None:
        calls.append(("emit", _task.session_id))

    async def fake_run_task_headless(**kwargs: object) -> None:
        calls.append(("run_headless", kwargs))

    def fake_bind_runtime(
        session_id: str,
        runtime: ProjectRuntime,
    ) -> None:
        calls.append(("bind_runtime", (session_id, runtime)))

    monkeypatch.setattr(agent_board_routes, "get_agent_board_store", lambda: fake_store)
    monkeypatch.setattr(agent_board_routes, "get_engine", lambda: FakeEngine())
    monkeypatch.setattr(
        agent_board_routes, "emit_board_task_changed", fake_emit_board_task_changed
    )
    monkeypatch.setattr(
        agent_board_routes, "_run_task_headless", fake_run_task_headless
    )
    monkeypatch.setattr(
        agent_board_routes,
        "bind_session_runtime_record",
        fake_bind_runtime,
    )
    runtime = _sandbox_runtime()
    monkeypatch.setattr(
        agent_board_routes,
        "project_runtime",
        lambda *_args: runtime,
    )
    monkeypatch.setattr(
        agent_board_routes, "resolve_bootstrap_model", lambda _user_id: None
    )

    await agent_board_routes._maybe_auto_run_task(project.id, task, "u1")

    assert ("emit", "session-auto") in calls
    run_calls = [payload for name, payload in calls if name == "run_headless"]
    assert len(run_calls) == 1
    assert run_calls[0]["session_id"] == "session-auto"
    assert run_calls[0]["initialize_solution"] is True
    create_kwargs = next(payload for name, payload in calls if name == "create_session")
    assert create_kwargs["workspace_path"] == project.workspace_path
    assert create_kwargs["materialize_workspace"] is True
    assert create_kwargs["defer_solution_init"] is True
    assert ("bind_runtime", ("session-auto", runtime)) in calls


@pytest.mark.asyncio
async def test_headless_task_prepares_task_branch_before_chat(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = AgentBoardProject(
        id=7,
        user_id="u1",
        name="Task Repo",
        description="",
        workspace_path="/root/projects/p-7",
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
        status=AgentBoardTaskStatus.TODO,
        assignee_type="agent",
        assignee_name="default",
        agent_config_id=None,
        session_id="task-session",
        solution_id="app-dev",
        biz_role_id="default",
        origin_session_id=None,
        created_at="2026-01-01T00:00:00+00:00",
        updated_at="2026-01-01T00:00:00+00:00",
    )
    prepared: list[int] = []
    cleanup_order: list[str] = []
    execution_order: list[str] = []

    class FakeEngine:
        def rebind_session_workspace(self, session_id: str) -> bool:
            assert session_id == "task-session"
            execution_order.append("rebind")
            return True

        async def run_deferred_solution_init(self, session_id: str) -> None:
            assert session_id == "task-session"
            execution_order.append("solution_init")

        async def chat(self, *_args: object, **_kwargs: object) -> object:
            assert prepared == [task.id]
            execution_order.append("chat")
            return SimpleNamespace(
                structured_result={},
                finish_reason="terminal_tool",
                status="completed",
            )

        async def stop_all_background_tasks(self, session_id: str) -> None:
            assert session_id == "task-session"
            cleanup_order.append("stop_backgrounds")

    class FakeStore:
        def get(self, project_id: int) -> AgentBoardProject | None:
            assert project_id == project.id
            return project

        def get_task(self, _task_id: int, _project_id: int) -> None:
            return None

        def update_task(self, *_args: object, **_kwargs: object) -> AgentBoardTask:
            return task

    class FakeSocket:
        async def emit(self, *_args: object, **_kwargs: object) -> None:
            return None

    class FakeBridge:
        chat_ended = True

    background_sessions: dict[str, asyncio.Task[None]] = {}

    def fake_prepare(**_kwargs: object) -> agent_board_routes.TaskWorkspace:
        prepared.append(task.id)
        execution_order.append("prepare")
        return agent_board_routes.TaskWorkspace(
            "shared", project.workspace_path, "not_git", project.workspace_path
        )

    monkeypatch.setattr(agent_board_routes, "get_engine", lambda: FakeEngine())
    monkeypatch.setattr(agent_board_routes, "get_socketio_server", lambda: FakeSocket())
    monkeypatch.setattr(
        agent_board_routes, "get_agent_board_store", lambda: FakeStore()
    )
    monkeypatch.setattr(
        agent_board_routes, "create_socket_bridge", lambda *_args: FakeBridge()
    )
    monkeypatch.setattr(
        agent_board_routes, "get_background_sessions", lambda: background_sessions
    )
    monkeypatch.setattr(agent_board_routes, "prepare_task_workspace", fake_prepare)
    monkeypatch.setattr(
        agent_board_routes, "project_runtime", lambda *_args: _sandbox_runtime()
    )
    monkeypatch.setattr(
        agent_board_routes, "_get_user_home_or_raise", lambda _user: Path("/tmp")
    )
    monkeypatch.setattr(
        agent_board_routes, "_resolve_dir_path", lambda *_args: Path("/tmp/project")
    )
    monkeypatch.setattr(
        agent_board_routes,
        "enrich_task_handoff",
        lambda workspace, **_kwargs: workspace,
    )

    def fake_cleanup(_workspace: object, **_kwargs: object) -> None:
        cleanup_order.append("cleanup_worktree")

    monkeypatch.setattr(
        agent_board_routes,
        "cleanup_task_workspace",
        fake_cleanup,
    )

    await agent_board_routes._run_task_headless(
        project_id=project.id,
        task=task,
        message="do it",
        session_id="task-session",
        initialize_solution=True,
    )
    await background_sessions["task-session"]

    assert prepared == [task.id]
    assert execution_order == ["prepare", "rebind", "solution_init", "chat"]
    assert cleanup_order == ["stop_backgrounds", "cleanup_worktree"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("initial_status", "expected_session_id", "should_remove_session"),
    [
        (AgentBoardTaskStatus.RUNNING, "task-session", False),
        (AgentBoardTaskStatus.TODO, None, True),
    ],
)
async def test_headless_task_prepare_failure_remains_retryable(
    monkeypatch: pytest.MonkeyPatch,
    initial_status: AgentBoardTaskStatus,
    expected_session_id: str | None,
    should_remove_session: bool,
) -> None:
    project = AgentBoardProject(
        id=7,
        user_id="u1",
        name="Task Repo",
        description="",
        workspace_path="/root/projects/p-7",
        create_mode="blank",
        status="running",
        created_at="2026-01-01T00:00:00+00:00",
        updated_at="2026-01-01T00:00:00+00:00",
    )
    task = AgentBoardTask(
        id=4,
        project_id=project.id,
        title="返工任务",
        description="",
        status=initial_status,
        assignee_type="agent",
        assignee_name="default",
        agent_config_id=None,
        session_id="task-session",
        solution_id="app-dev",
        biz_role_id="default",
        origin_session_id=None,
        created_at="2026-01-01T00:00:00+00:00",
        updated_at="2026-01-01T00:00:00+00:00",
    )
    statuses: list[AgentBoardTaskStatus] = []
    removed_sessions: list[tuple[int, str]] = []

    class FakeStore:
        current_task = task

        def get(self, _project_id: int) -> AgentBoardProject:
            return project

        def get_task(self, _task_id: int, _project_id: int) -> AgentBoardTask:
            return self.current_task

        def update_task(
            self, _task_id: int, _project_id: int, **updates: object
        ) -> AgentBoardTask:
            self.current_task = replace(self.current_task, **updates)
            statuses.append(self.current_task.status)
            return self.current_task

        def remove_session(self, project_id: int, session_id: str) -> bool:
            removed_sessions.append((project_id, session_id))
            return True

    class FakeEngine:
        async def chat(self, *_args: object, **_kwargs: object) -> None:
            raise AssertionError("仓库准备失败后不应启动智能体")

    class FakeSocket:
        async def emit(self, *_args: object, **_kwargs: object) -> None:
            return None

    class FakeBridge:
        chat_ended = True

    def fail_prepare(**_kwargs: object) -> None:
        raise RuntimeError("工作区不能快进")

    async def no_op_async(*_args: object, **_kwargs: object) -> None:
        return None

    fake_store = FakeStore()
    background_sessions: dict[str, asyncio.Task[None]] = {}
    monkeypatch.setattr(agent_board_routes, "get_engine", lambda: FakeEngine())
    monkeypatch.setattr(agent_board_routes, "get_socketio_server", lambda: FakeSocket())
    monkeypatch.setattr(agent_board_routes, "get_agent_board_store", lambda: fake_store)
    monkeypatch.setattr(
        agent_board_routes, "create_socket_bridge", lambda *_args: FakeBridge()
    )
    monkeypatch.setattr(
        agent_board_routes, "get_background_sessions", lambda: background_sessions
    )
    monkeypatch.setattr(agent_board_routes, "prepare_task_workspace", fail_prepare)
    monkeypatch.setattr(
        agent_board_routes, "project_runtime", lambda *_args: _sandbox_runtime()
    )
    monkeypatch.setattr(
        agent_board_routes, "_get_user_home_or_raise", lambda _user: Path("/tmp")
    )
    monkeypatch.setattr(
        agent_board_routes, "_resolve_dir_path", lambda *_args: Path("/tmp/project")
    )
    monkeypatch.setattr(
        agent_board_routes, "sync_task_runtime_events", lambda _task: None
    )
    monkeypatch.setattr(
        agent_board_routes, "_settle_session_from_submit_result", lambda _task: None
    )
    monkeypatch.setattr(agent_board_routes, "emit_board_task_changed", no_op_async)
    monkeypatch.setattr(agent_board_routes, "notify_origin_session", no_op_async)

    await agent_board_routes._run_task_headless(
        project_id=project.id,
        task=task,
        message="返工",
        session_id="task-session",
        reset_on_prepare_failure=should_remove_session,
    )
    await background_sessions["task-session"]
    await asyncio.sleep(0)

    assert fake_store.current_task.status == AgentBoardTaskStatus.TODO
    assert fake_store.current_task.session_id == expected_session_id
    assert bool(removed_sessions) is should_remove_session
    assert AgentBoardTaskStatus.REVIEW not in statuses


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
            "workspace_path": "/root/task-ports-app",
            "create_mode": "blank",
        },
    )
    assert project_response.status_code == 200
    project_id = project_response.json()["id"]
    calls: list[dict[str, object]] = []

    async def fake_run_task_headless(**kwargs: object) -> None:
        calls.append(kwargs)

    monkeypatch.setattr(
        agent_board_routes, "_run_task_headless", fake_run_task_headless
    )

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
            "workspace_path": "/root/exhausted-app",
            "create_mode": "blank",
        },
    )

    assert response.status_code == 409
    assert response.json() == {"detail": "端口池已耗尽"}
    assert get_engine().list_sessions(user_id="u1") == []
    assert get_agent_board_store().list_for_user("u1") == []
