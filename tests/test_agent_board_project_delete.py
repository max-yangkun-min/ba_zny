from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from tests._helpers.app_runtime import offline_maintenance as offline_maintenance
from auth_test_utils import get_current_auth_harness
from blade_agent.host.agent_board.models import AgentBoardTaskStatus
from blade_agent.host.agent_board.task_workspace import TaskWorkspace
from blade_agent.host.db import get_host_id
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_engine, get_user_db
from blade_agent.server.routes import agent_board as agent_board_routes


pytestmark = pytest.mark.usefixtures("offline_maintenance")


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


def test_delete_project_keeps_workspace_files(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    project_dir = user_home / "delete-me"
    nested_file = project_dir / "src" / "main.ts"
    nested_file.parent.mkdir(parents=True)
    nested_file.write_text("export const ok = true\n", encoding="utf-8")

    project = get_agent_board_store().create(
        user_id="u1",
        name="Delete Me",
        description="",
        workspace_path="/root/delete-me",
        create_mode="blank",
    )
    get_agent_board_store().acquire_port_lease(
        host_id=get_host_id(),
        scope_kind="project",
        scope_id=str(project.id),
        runtime_user_id="u1",
        candidate_ports=[21000],
        listening_ports=set(),
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert response.json() == {"ok": True}
    assert nested_file.exists()
    assert get_agent_board_store().get_for_user(project.id, "u1") is None
    assert (
        get_agent_board_store().list_port_leases(
            host_id=get_host_id(),
            runtime_user_id="u1",
        )
        == []
    )


def test_delete_daemon_project_does_not_resolve_local_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    store = get_agent_board_store()
    project = store.create(
        user_id="u1",
        name="Daemon Project",
        description="",
        workspace_path="/home/u/project",
        create_mode="local",
    )
    monkeypatch.setattr(
        store,
        "get_runtime",
        lambda _project_id: SimpleNamespace(runtime_type="daemon"),
    )
    monkeypatch.setattr(
        get_engine(),
        "ensure_user_home_async",
        AsyncMock(side_effect=AssertionError("daemon must not resolve local home")),
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert store.get_for_user(project.id, "u1") is None


def test_delete_project_cleans_registered_task_worktrees(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    store = get_agent_board_store()
    project = store.create(
        user_id="u1",
        name="Task Project",
        description="",
        workspace_path="/root/task-project",
        create_mode="blank",
    )
    workspace = TaskWorkspace(
        mode="git_worktree",
        workspace_path="/root/.blade/worktrees/1/abc",
        serial_reason="",
        project_workspace_path=project.workspace_path,
        repo_root=project.workspace_path,
        worktree_root="/root/.blade/worktrees/1/abc",
        branch="blade/task/1-abc",
    )
    store.create_task(
        project.id,
        title="开发",
        status=AgentBoardTaskStatus.REVIEW,
        assignee_type="agent",
        assignee_name="开发智能体",
        execution_json=workspace.to_json(),
    )
    cleaned: list[TaskWorkspace] = []
    monkeypatch.setattr(
        agent_board_routes,
        "cleanup_task_workspace",
        lambda task_workspace, *, user_home: cleaned.append(task_workspace),
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert cleaned == [workspace]
    assert store.get_for_user(project.id, "u1") is None


def test_delete_project_record_at_user_root_does_not_delete_files(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    sentinel = user_home / "keep.txt"
    sentinel.parent.mkdir(parents=True, exist_ok=True)
    sentinel.write_text("keep\n", encoding="utf-8")
    project = get_agent_board_store().create(
        user_id="u1",
        name="Root Project",
        description="",
        workspace_path="/root",
        create_mode="local",
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert sentinel.exists()
    assert get_agent_board_store().get_for_user(project.id, "u1") is None


def test_delete_project_record_at_workspace_root_does_not_delete_files(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    sentinel = user_home / "智能助手工作空间" / "linked-session" / "keep.txt"
    sentinel.parent.mkdir(parents=True, exist_ok=True)
    sentinel.write_text("keep\n", encoding="utf-8")
    project = get_agent_board_store().create(
        user_id="u1",
        name="Workspace Root",
        description="",
        workspace_path="/root/智能助手工作空间",
        create_mode="local",
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert sentinel.exists()
    assert get_agent_board_store().get_for_user(project.id, "u1") is None


def test_delete_project_removes_linked_session_state_but_keeps_workspace(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    user_home = engine.session_manager.local_user_home("u1")
    sentinel = user_home / "keep.txt"
    sentinel.parent.mkdir(parents=True, exist_ok=True)
    sentinel.write_text("keep\n", encoding="utf-8")
    project = get_agent_board_store().create(
        user_id="u1",
        name="Root Project",
        description="",
        workspace_path="/root",
        create_mode="local",
    )
    session_id = "linked-root-project"
    engine.session_manager.index.create(
        session_id=session_id,
        intent="linked",
        user_id="u1",
        is_persistent=True,
    )
    session_workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    get_agent_board_store().add_session(
        project_id=project.id,
        session_id=session_id,
        session_type="coding",
        label="后台任务",
        solution_id="app-dev",
        biz_role_id="default",
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert sentinel.exists()
    assert session_workspace.exists()
    assert engine.session_manager.index.get(session_id) is None
    assert get_agent_board_store().get_for_user(project.id, "u1") is None


def test_delete_project_keeps_readonly_workspace_files(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    project_dir = user_home / "readonly-app"
    readonly_file = project_dir / ".git" / "objects" / "aa" / "object-file"
    readonly_file.parent.mkdir(parents=True)
    readonly_file.write_text("git object\n", encoding="utf-8")
    readonly_file.chmod(0o400)
    project = get_agent_board_store().create(
        user_id="u1",
        name="Readonly App",
        description="",
        workspace_path="/root/readonly-app",
        create_mode="local",
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert readonly_file.exists()


def test_delete_project_keeps_linked_session_workspace(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    user_home = get_engine().session_manager.local_user_home("u1")
    project_dir = user_home / "with-session"
    project_dir.mkdir(parents=True)
    project = get_agent_board_store().create(
        user_id="u1",
        name="With Session",
        description="",
        workspace_path="/root/with-session",
        create_mode="local",
    )
    session_id = "linked-session-1"
    engine.session_manager.index.create(
        session_id=session_id,
        intent="linked",
        user_id="u1",
        is_persistent=True,
    )
    session_workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    session_workspace.mkdir(parents=True, exist_ok=True)
    (session_workspace / "generated.txt").write_text("generated\n", encoding="utf-8")
    get_agent_board_store().add_session(
        project_id=project.id,
        session_id=session_id,
        session_type="coding",
        label="后台任务",
        solution_id="app-dev",
        biz_role_id="default",
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert project_dir.exists()
    assert session_workspace.exists()
    assert engine.session_manager.index.get(session_id) is None


def test_delete_project_removes_stale_session_state_only(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    user_home = engine.session_manager.local_user_home("u1")
    project_dir = user_home / "with-stale-session"
    project_dir.mkdir(parents=True)
    project = get_agent_board_store().create(
        user_id="u1",
        name="With Stale Session",
        description="",
        workspace_path="/root/with-stale-session",
        create_mode="local",
    )
    session_id = "stale-linked-session"
    session_root = engine.session_manager.session_root(session_id)
    session_root.mkdir(parents=True, exist_ok=True)
    (session_root / "stale-state.json").write_text("orphaned state", encoding="utf-8")
    session_workspace = user_home / "智能助手工作空间" / session_id
    session_workspace.mkdir(parents=True, exist_ok=True)
    (session_workspace / "generated.txt").write_text("generated\n", encoding="utf-8")
    get_agent_board_store().add_session(
        project_id=project.id,
        session_id=session_id,
        session_type="coding",
        label="后台任务",
        solution_id="app-dev",
        biz_role_id="default",
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert project_dir.exists()
    # R2 deliberately retains the stable lock inode, never orphaned data.
    remaining_files = {str(path.relative_to(session_root)) for path in session_root.rglob("*") if path.is_file()}
    assert remaining_files == {".blade/history/.session.jsonl.lock"}
    assert session_workspace.exists()


def test_delete_project_validates_linked_sessions_before_project_dir(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    project_dir = user_home / "invalid-linked-session"
    project_dir.mkdir(parents=True)
    project = get_agent_board_store().create(
        user_id="u1",
        name="Invalid Linked Session",
        description="",
        workspace_path="/root/invalid-linked-session",
        create_mode="local",
    )
    get_agent_board_store().add_session(
        project_id=project.id,
        session_id="../bad-session",
        session_type="coding",
        label="bad",
        solution_id="app-dev",
        biz_role_id="default",
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 400
    assert project_dir.exists()
    assert get_agent_board_store().get_for_user(project.id, "u1") is not None


def test_delete_project_rejects_stale_manager_owned_session_root(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    user_home = engine.session_manager.local_user_home("u1")
    project_dir = user_home / "stale-users-session"
    project_dir.mkdir(parents=True)
    users_root = engine.session_manager.session_root("users")
    sentinel = users_root / "u2" / "keep.txt"
    sentinel.parent.mkdir(parents=True, exist_ok=True)
    sentinel.write_text("keep\n", encoding="utf-8")
    project = get_agent_board_store().create(
        user_id="u1",
        name="Stale Users Session",
        description="",
        workspace_path="/root/stale-users-session",
        create_mode="local",
    )
    get_agent_board_store().add_session(
        project_id=project.id,
        session_id="users",
        session_type="coding",
        label="bad",
        solution_id="app-dev",
        biz_role_id="default",
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 400
    assert project_dir.exists()
    assert sentinel.exists()
    assert get_agent_board_store().get_for_user(project.id, "u1") is not None


def test_delete_project_rejects_stale_hidden_session_root(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    user_home = engine.session_manager.local_user_home("u1")
    project_dir = user_home / "stale-memory-session"
    project_dir.mkdir(parents=True)
    memory_root = engine.session_manager.session_root(".memory")
    sentinel = memory_root / "keep.txt"
    sentinel.parent.mkdir(parents=True, exist_ok=True)
    sentinel.write_text("keep\n", encoding="utf-8")
    project = get_agent_board_store().create(
        user_id="u1",
        name="Stale Memory Session",
        description="",
        workspace_path="/root/stale-memory-session",
        create_mode="local",
    )
    get_agent_board_store().add_session(
        project_id=project.id,
        session_id=".memory",
        session_type="coding",
        label="bad",
        solution_id="app-dev",
        biz_role_id="default",
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 400
    assert project_dir.exists()
    assert sentinel.exists()
    assert get_agent_board_store().get_for_user(project.id, "u1") is not None


def test_delete_project_keeps_files_when_linked_session_cleanup_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    user_home = engine.session_manager.local_user_home("u1")
    project_dir = user_home / "cleanup-fails"
    project_dir.mkdir(parents=True)
    project = get_agent_board_store().create(
        user_id="u1",
        name="Cleanup Fails",
        description="",
        workspace_path="/root/cleanup-fails",
        create_mode="local",
    )
    session_id = "cleanup-fails-session"
    engine.session_manager.index.create(
        session_id=session_id,
        intent="linked",
        user_id="u1",
        is_persistent=True,
    )
    session_root = engine.session_manager.session_root(session_id)
    session_root.mkdir(parents=True, exist_ok=True)
    session_workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    (session_workspace / "generated.txt").write_text("generated\n", encoding="utf-8")
    get_agent_board_store().add_session(
        project_id=project.id,
        session_id=session_id,
        session_type="coding",
        label="后台任务",
        solution_id="app-dev",
        biz_role_id="default",
    )

    async def fail_delete_session(session_id: str) -> bool:
        raise RuntimeError("runtime cleanup failed")

    monkeypatch.setattr(engine, "delete_session_async", fail_delete_session)

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 500
    assert project_dir.exists()
    assert session_root.exists()
    assert session_workspace.exists()
    assert engine.session_manager.index.get(session_id) is not None
    assert get_agent_board_store().get_for_user(project.id, "u1") is not None


def test_register_project_session_rejects_path_like_session_id(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    project = get_agent_board_store().create(
        user_id="u1",
        name="Bad Session",
        description="",
        workspace_path="/root/bad-session",
        create_mode="local",
    )

    response = client.post(
        f"/api/agent-board/projects/{project.id}/sessions",
        headers=_auth(),
        json={
            "session_id": "../other-session",
            "session_type": "coding",
            "label": "bad",
        },
    )

    assert response.status_code == 400


def test_register_project_session_rejects_foreign_session(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    engine.session_manager.index.create(
        session_id="foreign-session",
        intent="foreign",
        user_id="u2",
        is_persistent=True,
    )
    project = get_agent_board_store().create(
        user_id="u1",
        name="Foreign Session",
        description="",
        workspace_path="/root/foreign-session",
        create_mode="local",
    )

    response = client.post(
        f"/api/agent-board/projects/{project.id}/sessions",
        headers=_auth("u1"),
        json={
            "session_id": "foreign-session",
            "session_type": "coding",
            "label": "foreign",
        },
    )

    assert response.status_code == 403


def test_register_project_session_rebinds_cached_runtime(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    session_id = engine.create_session("独立会话", user_id="u1")
    from tests._helpers.sandbox import use_bss_sandbox_for_test
    use_bss_sandbox_for_test(engine, session_id)
    original_workspace = engine.session_manager.sandbox_workspace_for_session(
        session_id
    )
    cached_runtime = engine._execution_runtime.runtime_for_session(session_id)
    background_manager = cached_runtime.background_manager
    user_home = engine.session_manager.local_user_home("u1")
    project_dir = user_home / "attached-project"
    project_dir.mkdir(parents=True)
    project = get_agent_board_store().create(
        user_id="u1",
        name="Attached Project",
        description="",
        workspace_path="/root/attached-project",
        create_mode="local",
    )

    async def noop_notify(
        _session_id: str,
        _change: dict[str, object],
    ) -> None:
        return None

    monkeypatch.setattr(
        agent_board_routes,
        "_notify_workspace_change",
        noop_notify,
    )

    response = client.post(
        f"/api/agent-board/projects/{project.id}/sessions",
        headers=_auth(),
        json={
            "session_id": session_id,
            "session_type": "coding",
            "label": "加入项目",
        },
    )

    assert response.status_code == 200, response.text
    assert cached_runtime.workspace_root == project_dir.resolve()
    assert cached_runtime.workspace_root != original_workspace.resolve()
    assert cached_runtime.background_manager is background_manager
    assert engine.session_manager.workspace_display_path(session_id) == (
        "/root/attached-project"
    )
    assert (
        engine.session_manager.history_store(session_id).entries()[-1]["kind"]
        == "workspace_change"
    )


def test_list_project_sessions_uses_current_session_intent(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    engine.session_manager.index.create(
        session_id="renamed-session",
        intent="原始名称",
        user_id="u1",
        is_persistent=True,
    )
    project = get_agent_board_store().create(
        user_id="u1",
        name="Rename Session",
        description="",
        workspace_path="/root/rename-session",
        create_mode="local",
    )
    get_agent_board_store().add_session(
        project_id=project.id,
        session_id="renamed-session",
        session_type="conversation",
        label="旧的项目会话标签",
        solution_id="app-dev",
        biz_role_id="default",
    )
    engine.session_manager.update_intent("renamed-session", "新的对话名称")
    expected_workspace_path = engine.session_manager.workspace_display_path(
        "renamed-session"
    )

    response = client.get(
        f"/api/agent-board/projects/{project.id}/sessions",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert response.json()[0]["label"] == "新的对话名称"
    assert response.json()[0]["workspace_path"] == expected_workspace_path


def test_remove_project_session_deletes_conversation_and_keeps_files(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    store = get_agent_board_store()
    user_home = engine.session_manager.local_user_home("u1")
    project_dir = user_home / "shared-project"
    project_dir.mkdir(parents=True)
    (project_dir / "app.txt").write_text("kept", encoding="utf-8")
    project = store.create(
        user_id="u1",
        name="Shared Project",
        description="",
        workspace_path="/root/shared-project",
        create_mode="local",
    )
    session_id = engine.create_session("共用工作区对话", user_id="u1")
    registered = client.post(
        f"/api/agent-board/projects/{project.id}/sessions",
        headers=_auth(),
        json={
            "session_id": session_id,
            "session_type": "conversation",
            "label": "对话",
        },
    )
    assert registered.status_code == 200, registered.text

    response = client.delete(
        f"/api/agent-board/projects/{project.id}/sessions/{session_id}",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert engine.session_manager.index.get(session_id) is None
    assert store.list_sessions(project.id) == []
    assert (project_dir / "app.txt").read_text(encoding="utf-8") == "kept"


@pytest.mark.parametrize("delete_route", ["project", "session"])
@pytest.mark.parametrize("association", ["current", "run", "link"])
def test_remove_project_session_refuses_board_task_execution_session(
    tmp_path: Path, delete_route: str, association: str,
) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    store = get_agent_board_store()
    project = store.create(
        user_id="u1",
        name="Task Project",
        description="",
        workspace_path="/root/task-project",
        create_mode="local",
    )
    session_id = engine.create_session("看板任务现场", user_id="u1")
    workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    (workspace / "result.txt").write_text("deliverable", encoding="utf-8")
    store.add_session(
        project_id=project.id,
        session_id=session_id,
        session_type="conversation",
        label="任务现场",
        solution_id="app-dev",
        biz_role_id="default",
        board_task_id=None,
    )
    task = store.create_task(
        project.id,
        title="设计交付",
        status=AgentBoardTaskStatus.REVIEW,
        assignee_type="agent",
        assignee_name="设计智能体",
        session_id=session_id if association == "current" else None,
    )
    if association == "run":
        run = store.create_task_run(task.id, project.id)
        assert run is not None
        assert store.claim_task_run(run.id) is not None
        assert store.bind_task_run_session(run.id, session_id=session_id) is not None
        store.update_task(task.id, project.id, session_id=None)
    if association == "link":
        store.remove_session(project.id, session_id)
        store.add_session(
            project_id=project.id,
            session_id=session_id,
            session_type="agent_board_task",
            label="任务现场",
            solution_id="app-dev",
            biz_role_id="default",
            board_task_id=task.id,
        )

    path = (
        f"/api/agent-board/projects/{project.id}/sessions/{session_id}"
        if delete_route == "project"
        else f"/api/sessions/{session_id}"
    )
    response = client.delete(path, headers=_auth())

    assert response.status_code == 409
    assert "看板卡片" in response.json()["detail"]
    assert engine.session_manager.index.get(session_id) is not None
    assert store.list_sessions(project.id)[0].session_id == session_id
    assert store.get_task(task.id, project.id) is not None
    assert (workspace / "result.txt").read_text(encoding="utf-8") == "deliverable"


def test_remove_project_session_restores_link_when_deletion_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    store = get_agent_board_store()
    user_home = engine.session_manager.local_user_home("u1")
    (user_home / "rollback-project").mkdir(parents=True)
    project = store.create(
        user_id="u1",
        name="Rollback Project",
        description="",
        workspace_path="/root/rollback-project",
        create_mode="local",
    )
    session_id = engine.create_session("对话", user_id="u1")
    store.add_session(
        project_id=project.id,
        session_id=session_id,
        session_type="conversation",
        label="对话",
        solution_id="app-dev",
        biz_role_id="default",
    )

    async def fail_delete(_session_id: str) -> bool:
        raise RuntimeError("runtime cleanup failed")

    monkeypatch.setattr(engine, "delete_session_async", fail_delete)

    response = client.delete(
        f"/api/agent-board/projects/{project.id}/sessions/{session_id}",
        headers=_auth(),
    )

    assert response.status_code == 500
    assert store.get_by_session(session_id) == project
    assert engine.session_manager.index.get(session_id) is not None


def test_remove_project_session_rejects_running_conversation(tmp_path: Path) -> None:
    from blade_agent.host.sessions import SessionStatus

    client = _make_client(tmp_path)
    engine = get_engine()
    store = get_agent_board_store()
    user_home = engine.session_manager.local_user_home("u1")
    (user_home / "busy-project").mkdir(parents=True)
    project = store.create(
        user_id="u1",
        name="Busy Project",
        description="",
        workspace_path="/root/busy-project",
        create_mode="local",
    )
    session_id = engine.create_session("运行中的对话", user_id="u1")
    store.add_session(
        project_id=project.id,
        session_id=session_id,
        session_type="conversation",
        label="对话",
        solution_id="app-dev",
        biz_role_id="default",
    )
    engine.session_manager.index.update_status(session_id, SessionStatus.RUNNING)

    response = client.delete(
        f"/api/agent-board/projects/{project.id}/sessions/{session_id}",
        headers=_auth(),
    )

    assert response.status_code == 409
    assert engine.session_manager.index.get(session_id) is not None

    deleted = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert deleted.status_code == 409
    assert store.get_for_user(project.id, "u1") is not None


def test_register_project_session_uses_shared_project_workspace(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    engine.session_manager.index.create(
        session_id="shared-session",
        intent="shared",
        user_id="u1",
        is_persistent=True,
    )
    project = get_agent_board_store().create(
        user_id="u1",
        name="Shared Project",
        description="",
        workspace_path="/root/shared-project",
        create_mode="local",
    )

    response = client.post(
        f"/api/agent-board/projects/{project.id}/sessions",
        headers=_auth(),
        json={
            "session_id": "shared-session",
            "session_type": "conversation",
            "label": "shared",
        },
    )

    assert response.status_code == 200, response.text
    assert engine.session_manager.index.get("shared-session").workspace_path is None
    assert engine.session_manager.workspace_display_path("shared-session") == (
        "/root/shared-project"
    )


def test_register_project_session_transfers_draft_port_leases(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    store = get_agent_board_store()
    session_id = engine.create_session(
        "已有应用草稿",
        user_id="u1",
        solution_id="app-dev",
    )
    lease = store.acquire_port_lease(
        host_id=get_host_id(),
        scope_kind="session",
        scope_id=session_id,
        runtime_user_id="u1",
        candidate_ports=[21000],
        listening_ports=set(),
    )
    store.register_port_preview(
        host_id=get_host_id(),
        scope_kind="session",
        scope_id=session_id,
        runtime_user_id="u1",
        host_port=lease.host_port,
        preview_path="/app",
    )
    user_home = engine.session_manager.local_user_home("u1")
    (user_home / "lease-project").mkdir(parents=True)
    project = store.create(
        user_id="u1",
        name="Lease Project",
        description="",
        workspace_path="/root/lease-project",
        create_mode="local",
    )

    response = client.post(
        f"/api/agent-board/projects/{project.id}/sessions",
        headers=_auth(),
        json={
            "session_id": session_id,
            "session_type": "conversation",
            "label": "已有应用草稿",
            "solution_id": "app-dev",
        },
    )

    assert response.status_code == 200, response.text
    assert store.list_scope_port_leases(
        host_id=get_host_id(),
        scope_kind="session",
        scope_id=session_id,
        runtime_user_id="u1",
    ) == []
    project_leases = store.list_scope_port_leases(
        host_id=get_host_id(),
        scope_kind="project",
        scope_id=str(project.id),
        runtime_user_id="u1",
    )
    assert len(project_leases) == 1
    assert project_leases[0].host_port == 21000
    assert project_leases[0].preview_path == "/app"


def test_register_project_session_keeps_draft_leases_when_rebind_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    store = get_agent_board_store()
    session_id = engine.create_session(
        "无法挂载的应用草稿",
        user_id="u1",
        solution_id="app-dev",
    )
    store.acquire_port_lease(
        host_id=get_host_id(),
        scope_kind="session",
        scope_id=session_id,
        runtime_user_id="u1",
        candidate_ports=[21000],
        listening_ports=set(),
    )
    user_home = engine.session_manager.local_user_home("u1")
    (user_home / "failed-lease-project").mkdir(parents=True)
    project = store.create(
        user_id="u1",
        name="Failed Lease Project",
        description="",
        workspace_path="/root/failed-lease-project",
        create_mode="local",
    )
    original_rebind = engine.rebind_session_workspace
    rebind_calls = 0

    def fail_first_rebind(target_session_id: str) -> None:
        nonlocal rebind_calls
        rebind_calls += 1
        if rebind_calls == 1:
            raise RuntimeError("workspace rebind failed")
        original_rebind(target_session_id)

    monkeypatch.setattr(engine, "rebind_session_workspace", fail_first_rebind)

    with pytest.raises(RuntimeError, match="workspace rebind failed"):
        client.post(
            f"/api/agent-board/projects/{project.id}/sessions",
            headers=_auth(),
            json={
                "session_id": session_id,
                "session_type": "conversation",
                "label": "无法挂载的应用草稿",
                "solution_id": "app-dev",
            },
        )

    assert store.get_by_session(session_id) is None
    session_leases = store.list_scope_port_leases(
        host_id=get_host_id(),
        scope_kind="session",
        scope_id=session_id,
        runtime_user_id="u1",
    )
    assert len(session_leases) == 1
    assert session_leases[0].host_port == 21000
    assert store.list_scope_port_leases(
        host_id=get_host_id(),
        scope_kind="project",
        scope_id=str(project.id),
        runtime_user_id="u1",
    ) == []


def test_register_project_session_merges_draft_and_project_ports(
    tmp_path: Path,
) -> None:
    """草稿和项目各自持有的端口都归到项目名下——端口不变，只换归属，不会撞车。"""
    client = _make_client(tmp_path)
    engine = get_engine()
    store = get_agent_board_store()
    session_id = engine.create_session(
        "已有端口的草稿",
        user_id="u1",
        solution_id="app-dev",
    )
    store.acquire_port_lease(
        host_id=get_host_id(),
        scope_kind="session",
        scope_id=session_id,
        runtime_user_id="u1",
        candidate_ports=[21000, 21001],
        listening_ports=set(),
    )
    user_home = engine.session_manager.local_user_home("u1")
    (user_home / "merged-lease-project").mkdir(parents=True)
    project = store.create(
        user_id="u1",
        name="Merged Lease Project",
        description="",
        workspace_path="/root/merged-lease-project",
        create_mode="local",
    )
    store.acquire_port_lease(
        host_id=get_host_id(),
        scope_kind="project",
        scope_id=str(project.id),
        runtime_user_id="u1",
        candidate_ports=[21000, 21001],
        listening_ports={21000},
    )

    response = client.post(
        f"/api/agent-board/projects/{project.id}/sessions",
        headers=_auth(),
        json={
            "session_id": session_id,
            "session_type": "conversation",
            "label": "已有端口的草稿",
            "solution_id": "app-dev",
        },
    )

    assert response.status_code == 200
    assert store.list_scope_port_leases(
        host_id=get_host_id(),
        scope_kind="session",
        scope_id=session_id,
        runtime_user_id="u1",
    ) == []
    assert sorted(
        lease.host_port
        for lease in store.list_scope_port_leases(
            host_id=get_host_id(),
            scope_kind="project",
            scope_id=str(project.id),
            runtime_user_id="u1",
        )
    ) == [21000, 21001]


def test_register_project_session_rejects_existing_project(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    engine.session_manager.index.create(
        session_id="linked-session",
        intent="linked",
        user_id="u1",
        is_persistent=True,
    )
    store = get_agent_board_store()
    first = store.create(
        user_id="u1",
        name="First Project",
        description="",
        workspace_path="/root/first-project",
        create_mode="local",
    )
    second = store.create(
        user_id="u1",
        name="Second Project",
        description="",
        workspace_path="/root/second-project",
        create_mode="local",
    )
    store.add_session(
        project_id=first.id,
        session_id="linked-session",
        session_type="coding",
        label="first",
        solution_id="app-dev",
        biz_role_id="default",
    )
    response = client.post(
        f"/api/agent-board/projects/{second.id}/sessions",
        headers=_auth(),
        json={
            "session_id": "linked-session",
            "session_type": "coding",
            "label": "second",
        },
    )

    assert response.status_code == 409
    assert store.get_by_session("linked-session") == first


def test_list_factory_drafts_excludes_linked_headless_and_other_users(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    index = engine.session_manager.index
    index.create(
        session_id="visible-draft",
        intent="客户管理系统",
        user_id="u1",
        solution_id="app-dev",
        biz_role_id="default",
        is_persistent=True,
    )
    index.create(
        session_id="linked-draft",
        intent="已保存项目",
        user_id="u1",
        solution_id="app-dev",
        biz_role_id="default",
        is_persistent=True,
    )
    index.create(
        session_id="headless-draft",
        intent="后台会话",
        user_id="u1",
        solution_id="app-dev",
        biz_role_id="default",
        is_persistent=True,
        is_headless=True,
    )
    index.create(
        session_id="other-user-draft",
        intent="其他用户草稿",
        user_id="u2",
        solution_id="app-dev",
        biz_role_id="default",
        is_persistent=True,
    )
    index.create(
        session_id="general-chat",
        intent="普通聊天",
        user_id="u1",
        solution_id="general_chat",
        biz_role_id="default",
        is_persistent=True,
    )
    store = get_agent_board_store()
    project = store.create(
        user_id="u1",
        name="Saved Project",
        description="",
        workspace_path="/root/saved-project",
        create_mode="local",
    )
    store.add_session(
        project_id=project.id,
        session_id="linked-draft",
        session_type="coding",
        label="linked",
        solution_id="app-dev",
        biz_role_id="default",
    )

    response = client.get("/api/agent-board/drafts", headers=_auth())

    assert response.status_code == 200
    assert response.json() == [
        {
            "session_id": "visible-draft",
            "session_type": "draft",
            "label": "客户管理系统",
            "biz_role_id": "default",
            "created_at": index.get("visible-draft").updated_at.isoformat(),
        }
    ]


def test_create_task_rejects_origin_session_from_another_project(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    engine.session_manager.index.create(
        session_id="other-main",
        intent="other main",
        user_id="u1",
        is_persistent=True,
    )
    store = get_agent_board_store()
    first = store.create(
        user_id="u1",
        name="First Project",
        description="",
        workspace_path="/root/first-project",
        create_mode="local",
    )
    second = store.create(
        user_id="u1",
        name="Second Project",
        description="",
        workspace_path="/root/second-project",
        create_mode="local",
    )
    store.add_session(
        project_id=first.id,
        session_id="other-main",
        session_type="coding",
        label="main",
        solution_id="app-dev",
        biz_role_id="default",
    )

    response = client.post(
        f"/api/agent-board/projects/{second.id}/board-tasks",
        headers=_auth(),
        json={
            "title": "不能跨项目",
            "assignee_type": "user",
            "origin_session_id": "other-main",
        },
    )

    assert response.status_code == 409
    assert response.json()["detail"] == "session 不属于当前任务看板"
