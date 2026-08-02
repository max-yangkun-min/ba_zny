"""持久会话 workspace 路由测试。"""

from pathlib import Path

from blade_agent.host.sessions.manager import SessionManager


def test_legacy_temp_session_uses_user_workspace_under_single_track(tmp_path: Path) -> None:
    mgr = SessionManager(tmp_path)
    mgr.index.create(
        session_id="sess-a",
        intent="",
        user_id="user-1",
        is_persistent=False,
    )

    workspace = mgr.sandbox_workspace_for_session("sess-a")
    assert workspace == tmp_path / "users" / "user-1" / "智能助手工作空间" / "sess-a"


def test_persistent_session_uses_per_session_workspace_under_user_home(tmp_path: Path) -> None:
    mgr = SessionManager(tmp_path)
    mgr.index.create(
        session_id="sess-b",
        intent="",
        user_id="user-1",
        is_persistent=True,
    )
    mgr.index.create(
        session_id="sess-c",
        intent="",
        user_id="user-1",
        is_persistent=True,
    )

    workspace_b = mgr.sandbox_workspace_for_session("sess-b")
    workspace_c = mgr.sandbox_workspace_for_session("sess-c")
    # Each persistent session gets its own workspace dir under the user home
    assert workspace_b != workspace_c
    assert "sess-b" in str(workspace_b)
    assert "sess-c" in str(workspace_c)
    assert workspace_b.exists()
    assert workspace_c.exists()


def test_migrated_session_workspace_wins_over_project_workspace(tmp_path: Path) -> None:
    mgr = SessionManager(tmp_path / "state")
    mgr.index.create(
        session_id="v1035-session",
        intent="历史项目会话",
        user_id="user-1",
        workspace_path="/root/智能助手工作空间/v1035-session",
    )
    mgr.set_project_workspace_resolver(
        lambda session_id: "/root/projects/current"
        if session_id == "v1035-session"
        else None
    )
    user_home = tmp_path / "users" / "user-1"
    mgr.register_user_home("user-1", user_home)

    assert mgr.workspace_display_path("v1035-session") == (
        "/root/智能助手工作空间/v1035-session"
    )
    assert mgr.sandbox_workspace_for_session("v1035-session") == (
        user_home / "智能助手工作空间" / "v1035-session"
    ).resolve()


def test_purge_persistent_user_workspace_removes_dir(tmp_path: Path) -> None:
    mgr = SessionManager(tmp_path)
    mgr.index.create(
        session_id="sess-e",
        intent="",
        user_id="user-1",
        is_persistent=True,
    )
    workspace = mgr.sandbox_workspace_for_session("sess-e")
    (workspace / "private.txt").write_text("secret")

    purged = mgr.purge_persistent_user_workspace("user-1")

    assert purged is True
    assert not workspace.exists()


def test_purge_persistent_user_workspace_noop_when_absent(tmp_path: Path) -> None:
    mgr = SessionManager(tmp_path)
    assert mgr.purge_persistent_user_workspace("user-unknown") is False


def test_persistent_session_without_user_id_falls_back_to_session_scope(tmp_path: Path) -> None:
    mgr = SessionManager(tmp_path)
    mgr.index.create(
        session_id="sess-d",
        intent="",
        user_id=None,
        is_persistent=True,
    )

    workspace = mgr.sandbox_workspace_for_session("sess-d")
    assert workspace == tmp_path / "sess-d" / "workspace"
