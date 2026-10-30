from __future__ import annotations

import pytest

from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_engine, get_user_db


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


def test_rename_project_keeps_physical_directory(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    old_dir = user_home / "旧项目"
    old_dir.mkdir(parents=True)
    (old_dir / "README.md").write_text("keep\n", encoding="utf-8")
    project = get_agent_board_store().create(
        user_id="u1",
        name="旧项目",
        description="",
        workspace_path="/root/旧项目",
        create_mode="local",
    )

    response = client.patch(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
        json={"name": "新项目"},
    )

    assert response.status_code == 200
    assert response.json()["workspace_path"] == "/root/旧项目"
    assert (old_dir / "README.md").read_text(encoding="utf-8") == "keep\n"
    assert not (user_home / "新项目").exists()
    stored = get_agent_board_store().get_for_user(project.id, "u1")
    assert stored is not None
    assert stored.workspace_path == "/root/旧项目"


def test_ai_rename_only_updates_project_while_it_is_unnamed(tmp_path: Path) -> None:
    _make_client(tmp_path)
    store = get_agent_board_store()
    project = store.create(
        user_id="u1",
        name="未命名",
        description="",
        workspace_path="/root/projects/project-1",
        create_mode="blank",
    )

    renamed = store.update_name_if_matches(
        project.id,
        "u1",
        expected_name="未命名",
        name="AI 项目名",
    )
    assert renamed is not None
    assert renamed.name == "AI 项目名"

    store.update_fields(project.id, "u1", name="用户项目名")
    skipped = store.update_name_if_matches(
        project.id,
        "u1",
        expected_name="未命名",
        name="另一个 AI 项目名",
    )

    assert skipped is None
    stored = store.get_for_user(project.id, "u1")
    assert stored is not None
    assert stored.name == "用户项目名"


def test_project_files_hide_git_directory(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    project_dir = user_home / "日程管理"
    (project_dir / ".git").mkdir(parents=True)
    (project_dir / "src").mkdir()
    project = get_agent_board_store().create(
        user_id="u1",
        name="日程管理",
        description="",
        workspace_path="/root/日程管理",
        create_mode="local",
    )

    response = client.get(
        f"/api/agent-board/projects/{project.id}/dirs/%2Froot%2F日程管理",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert [entry["name"] for entry in response.json()] == ["src"]


def test_rename_managed_project_keeps_id_based_directory(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    old_dir = user_home / "projects" / "p-1"
    old_dir.mkdir(parents=True)
    (old_dir / "README.md").write_text("keep\n", encoding="utf-8")
    project = get_agent_board_store().create(
        user_id="u1",
        name="旧项目",
        description="",
        workspace_path="/root/projects/p-1",
        create_mode="local",
    )

    response = client.patch(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
        json={"name": "新项目"},
    )

    assert response.status_code == 200
    assert response.json()["workspace_path"] == "/root/projects/p-1"
    assert (old_dir / "README.md").read_text(encoding="utf-8") == "keep\n"
    assert not (user_home / "projects" / "新项目").exists()


def test_rename_session_workspace_project_keeps_workspace_path(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    user_home = get_engine().session_manager.local_user_home("u1")
    old_dir = user_home / "智能助手工作空间" / "session-123"
    old_dir.mkdir(parents=True)
    (old_dir / "README.md").write_text("keep\n", encoding="utf-8")
    project = get_agent_board_store().create(
        user_id="u1",
        name="旧项目",
        description="",
        workspace_path="/root/智能助手工作空间/session-123",
        create_mode="local",
    )

    response = client.patch(
        f"/api/agent-board/projects/{project.id}",
        headers=_auth(),
        json={"name": "新项目"},
    )

    assert response.status_code == 200
    assert response.json()["name"] == "新项目"
    assert response.json()["workspace_path"] == "/root/智能助手工作空间/session-123"
    assert (old_dir / "README.md").read_text(encoding="utf-8") == "keep\n"
    assert not (user_home / "智能助手工作空间" / "新项目").exists()
    stored = get_agent_board_store().get_for_user(project.id, "u1")
    assert stored is not None
    assert stored.workspace_path == "/root/智能助手工作空间/session-123"


def test_import_check_path_reaches_static_route(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    headers = _auth()
    home = get_engine().session_manager.local_user_home("u1")
    home.mkdir(parents=True, exist_ok=True)
    (home / "file.txt").write_text("sample", encoding="utf-8")
    for path, expected in [
        ("/root", {"exists": True, "is_dir": True}),
        ("/root/file.txt", {"exists": True, "is_dir": False}),
        ("/root/missing", {"exists": False, "is_dir": False}),
    ]:
        response = client.get(
            "/api/agent-board/projects/check-path", params={"path": path}, headers=headers,
        )
        assert response.status_code == 200
        assert response.json() == expected
    assert client.get("/api/agent-board/projects/999999", headers=headers).status_code == 404
    assert client.get("/api/agent-board/projects/check-path").status_code == 401
