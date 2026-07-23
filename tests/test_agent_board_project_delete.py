from __future__ import annotations

import stat
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_engine, get_user_db
from blade_agent.server.routes import agent_board as agent_board_routes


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


def test_delete_project_removes_cloud_project_dir(tmp_path: Path) -> None:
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
        dir_path="/root/delete-me",
        create_mode="blank",
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert response.json() == {"ok": True}
    assert not project_dir.exists()
    assert get_agent_board_store().get_for_user(project.id, "u1") is None


def test_delete_project_refuses_user_root(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    sentinel = user_home / "keep.txt"
    sentinel.parent.mkdir(parents=True, exist_ok=True)
    sentinel.write_text("keep\n", encoding="utf-8")
    project = get_agent_board_store().create(
        user_id="u1",
        name="Root Project",
        description="",
        dir_path="/root",
        create_mode="local",
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 400
    assert sentinel.exists()
    assert get_agent_board_store().get_for_user(project.id, "u1") is not None


def test_delete_project_refuses_session_workspace_root(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    sentinel = user_home / "智能助手工作空间" / "linked-session" / "keep.txt"
    sentinel.parent.mkdir(parents=True, exist_ok=True)
    sentinel.write_text("keep\n", encoding="utf-8")
    project = get_agent_board_store().create(
        user_id="u1",
        name="Workspace Root",
        description="",
        dir_path="/root/智能助手工作空间",
        create_mode="local",
    )

    response = client.delete(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
    )

    assert response.status_code == 400
    assert sentinel.exists()
    assert get_agent_board_store().get_for_user(project.id, "u1") is not None


def test_delete_project_validates_project_dir_before_linked_sessions(tmp_path: Path) -> None:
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
        dir_path="/root",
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

    assert response.status_code == 400
    assert sentinel.exists()
    assert session_workspace.exists()
    assert engine.session_manager.index.get(session_id) is not None
    assert get_agent_board_store().get_for_user(project.id, "u1") is not None


def test_delete_project_removes_readonly_files(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    project_dir = user_home / "readonly-app"
    readonly_file = project_dir / ".git" / "objects" / "aa" / "object-file"
    readonly_file.parent.mkdir(parents=True)
    readonly_file.write_text("git object\n", encoding="utf-8")
    readonly_file.chmod(stat.S_IREAD)
    project = get_agent_board_store().create(
        user_id="u1",
        name="Readonly App",
        description="",
        dir_path="/root/readonly-app",
        create_mode="local",
    )

    try:
        response = client.delete(
            f"/api/agent-board/projects/{project.id}",
            headers=_auth(),
        )
    finally:
        if readonly_file.exists():
            readonly_file.chmod(stat.S_IWRITE)

    assert response.status_code == 200
    assert not project_dir.exists()


def test_delete_project_removes_linked_session_workspaces(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    user_home = get_engine().session_manager.local_user_home("u1")
    project_dir = user_home / "with-session"
    project_dir.mkdir(parents=True)
    project = get_agent_board_store().create(
        user_id="u1",
        name="With Session",
        description="",
        dir_path="/root/with-session",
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
    assert not project_dir.exists()
    assert not session_workspace.exists()


def test_delete_project_removes_stale_linked_session_workspace(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    user_home = engine.session_manager.local_user_home("u1")
    project_dir = user_home / "with-stale-session"
    project_dir.mkdir(parents=True)
    project = get_agent_board_store().create(
        user_id="u1",
        name="With Stale Session",
        description="",
        dir_path="/root/with-stale-session",
        create_mode="local",
    )
    session_id = "stale-linked-session"
    session_root = engine.session_manager.session_root(session_id)
    session_root.mkdir(parents=True, exist_ok=True)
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
    assert not project_dir.exists()
    assert not session_root.exists()
    assert not session_workspace.exists()


def test_delete_project_validates_linked_sessions_before_project_dir(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    project_dir = user_home / "invalid-linked-session"
    project_dir.mkdir(parents=True)
    project = get_agent_board_store().create(
        user_id="u1",
        name="Invalid Linked Session",
        description="",
        dir_path="/root/invalid-linked-session",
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


def test_delete_project_rejects_stale_manager_owned_session_root(tmp_path: Path) -> None:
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
        dir_path="/root/stale-users-session",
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
        dir_path="/root/stale-memory-session",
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
        dir_path="/root/cleanup-fails",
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
        dir_path="/root/bad-session",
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
        dir_path="/root/foreign-session",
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
        dir_path="/root/rename-session",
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

    response = client.get(
        f"/api/agent-board/projects/{project.id}/sessions",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert response.json()[0]["label"] == "新的对话名称"


def test_register_project_session_rejects_existing_project_before_prepare(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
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
        dir_path="/root/first-project",
        create_mode="local",
    )
    second = store.create(
        user_id="u1",
        name="Second Project",
        description="",
        dir_path="/root/second-project",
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
    prepared: list[int] = []

    async def fake_prepare(*_args: object, **_kwargs: object) -> dict[str, str]:
        prepared.append(second.id)
        return {"branch": "main", "head_sha": "sha"}

    monkeypatch.setattr(
        agent_board_routes, "_prepare_project_session_repository", fake_prepare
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
    assert prepared == []
    assert store.get_by_session("linked-session") == first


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
        dir_path="/root/first-project",
        create_mode="local",
    )
    second = store.create(
        user_id="u1",
        name="Second Project",
        description="",
        dir_path="/root/second-project",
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
    assert response.json()["detail"] == "session 不属于当前软件工厂项目"
