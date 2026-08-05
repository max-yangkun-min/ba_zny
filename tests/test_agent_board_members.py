from __future__ import annotations

from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_engine, get_user_db
from blade_agent.server.routes.sessions_helpers import (
    _get_readable_session,
    _is_session_project_member,
)


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


def _ensure_user(user_id: str) -> None:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, f"user-{user_id}")


def _auth(user_id: str) -> dict[str, str]:
    _ensure_user(user_id)
    token = get_current_auth_harness().issue_token(
        sub=user_id, preferred_username=f"user-{user_id}"
    )
    return {"Authorization": f"Bearer {token}"}


def test_assignable_users_lists_registered_users(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("BLADE_ASSIGNABLE_USERS_ENABLED", "true")
    client = _make_client(tmp_path)
    for uid in ("alice", "bob", "carol"):
        _ensure_user(uid)
    resp = client.get("/api/agent-board/assignable-users", headers=_auth("alice"))
    assert resp.status_code == 200
    ids = {u["id"] for u in resp.json()}
    assert {"alice", "bob", "carol"} <= ids
    assert all({"id", "username", "avatar_url"} <= set(u) for u in resp.json())


def test_assignable_users_filters_to_same_org(tmp_path: Path) -> None:
    # 有组织时按同组织过滤（无需 BLADE_ASSIGNABLE_USERS_ENABLED）：
    # alice/bob 在 pla，carol 在 other-army，dave 未归属 → alice 只看到 pla 的人。
    client = _make_client(tmp_path)
    for uid in ("alice", "bob", "carol", "dave"):
        _ensure_user(uid)
    get_user_db().set_org_ids(
        {"alice": "pla", "bob": "pla", "carol": "other-army"}  # dave: 空
    )
    resp = client.get("/api/agent-board/assignable-users", headers=_auth("alice"))
    assert resp.status_code == 200
    ids = {u["id"] for u in resp.json()}
    assert ids == {"alice", "bob"}  # 含自己；别的组织与未归属的不可见


def test_assignable_users_empty_when_unassigned_and_flag_off(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 未归属组织 + 开关关闭 → 空（未归属者互不可见，也不回落成全量）。
    monkeypatch.setenv("BLADE_ASSIGNABLE_USERS_ENABLED", "false")
    client = _make_client(tmp_path)
    for uid in ("alice", "bob"):
        _ensure_user(uid)
    resp = client.get("/api/agent-board/assignable-users", headers=_auth("alice"))
    assert resp.status_code == 200
    assert resp.json() == []


def test_member_writes_reject_users_outside_actor_org(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    for uid in ("alice", "bob", "carol"):
        _ensure_user(uid)
    get_user_db().set_org_ids(
        {"alice": "pla", "bob": "pla", "carol": "other-army"}
    )

    created = client.post(
        "/api/agent-board/projects",
        headers=_auth("alice"),
        json={
            "name": "Org Project",
            "description": "",
            "workspace_path": "/root/org-project",
            "create_mode": "blank",
            "member_user_ids": ["bob", "carol"],
        },
    )
    assert created.status_code == 200
    project_id = created.json()["id"]
    members = get_agent_board_store().list_members(project_id)
    assert {member.user_id for member in members} == {"alice", "bob"}

    rejected = client.post(
        f"/api/agent-board/projects/{project_id}/members",
        json={"user_id": "carol"},
        headers=_auth("bob"),
    )
    assert rejected.status_code == 403
    assert rejected.json()["detail"] == "只能添加同组织成员"

    session_id = get_engine().create_session("pending org members", user_id="alice")
    pending = client.post(
        "/api/agent-board/projects/pending-members",
        json={"session_id": session_id, "user_ids": ["bob", "carol"]},
        headers=_auth("alice"),
    )
    assert pending.status_code == 200
    assert get_agent_board_store().list_pending_members(session_id) == ["bob"]


def test_project_members_and_visibility(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_ASSIGNABLE_USERS_ENABLED", "true")
    client = _make_client(tmp_path)
    for uid in ("alice", "bob", "carol", "dave"):
        _ensure_user(uid)
    project = get_agent_board_store().create(
        user_id="alice",
        name="协作项目",
        description="",
        workspace_path="/root/collab",
        create_mode="blank",
        member_user_ids=["bob"],
    )

    # owner + invited member listed
    members = client.get(
        f"/api/agent-board/projects/{project.id}/members", headers=_auth("alice")
    )
    assert members.status_code == 200
    roles = {m["user_id"]: m["role"] for m in members.json()}
    assert roles == {"alice": "owner", "bob": "member"}

    # member can view the project; non-member gets 404
    assert (
        client.get(
            f"/api/agent-board/projects/{project.id}", headers=_auth("bob")
        ).status_code
        == 200
    )
    assert (
        client.get(
            f"/api/agent-board/projects/{project.id}", headers=_auth("carol")
        ).status_code
        == 404
    )

    # member appears in bob's project list
    bob_projects = client.get("/api/agent-board/projects", headers=_auth("bob"))
    assert project.id in {p["id"] for p in bob_projects.json()}

    # any member may add another member (全员平权)
    added = client.post(
        f"/api/agent-board/projects/{project.id}/members",
        json={"user_id": "carol"},
        headers=_auth("bob"),
    )
    assert added.status_code == 200
    assert "carol" in {m["user_id"] for m in added.json()}

    # non-owner cannot remove members
    forbidden = client.delete(
        f"/api/agent-board/projects/{project.id}/members/carol",
        headers=_auth("bob"),
    )
    assert forbidden.status_code == 403

    # owner cannot be removed
    assert (
        client.delete(
            f"/api/agent-board/projects/{project.id}/members/alice",
            headers=_auth("alice"),
        ).status_code
        == 400
    )

    # owner removes a member
    removed = client.delete(
        f"/api/agent-board/projects/{project.id}/members/carol",
        headers=_auth("alice"),
    )
    assert removed.status_code == 200
    assert "carol" not in {m["user_id"] for m in removed.json()}


def test_task_user_assignment_resolves_username_to_member(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    for uid in ("alice", "bob", "carol"):
        _ensure_user(uid)
    project = get_agent_board_store().create(
        user_id="alice",
        name="P",
        description="",
        workspace_path="/root/p",
        create_mode="blank",
        member_user_ids=["bob"],
    )
    base = f"/api/agent-board/projects/{project.id}/board-tasks"

    # username of a member resolves to structured assignee_user_id
    ok = client.post(
        base,
        json={"title": "做设计", "assignee_type": "user", "assignee_name": "user-bob"},
        headers=_auth("alice"),
    )
    assert ok.status_code == 200, ok.text
    assert ok.json()["assignee_user_id"] == "bob"
    assert ok.json()["status"] == "todo"

    # a real user who is not a project member is rejected
    rejected = client.post(
        base,
        json={
            "title": "越权",
            "assignee_type": "user",
            "assignee_name": "user-carol",
        },
        headers=_auth("alice"),
    )
    assert rejected.status_code == 400

    # free-text label that matches no user stays a plain label (weak, allowed)
    label = client.post(
        base,
        json={"title": "占位", "assignee_type": "user", "assignee_name": "待定"},
        headers=_auth("alice"),
    )
    assert label.status_code == 200
    assert label.json()["assignee_user_id"] is None
    assert label.json()["assignee_name"] == "待定"


def test_task_dispatcher_and_assignee_can_update_task(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    for uid in ("dispatcher", "assignee", "member"):
        _ensure_user(uid)
    store = get_agent_board_store()
    project = store.create(
        user_id="dispatcher",
        name="P",
        description="",
        workspace_path="/root/p-dispatch",
        create_mode="blank",
        member_user_ids=["assignee", "member"],
    )
    get_engine().session_manager.index.create(
        session_id="origin-session",
        intent="dispatch task",
        user_id="dispatcher",
        is_persistent=True,
    )
    store.add_session(
        project_id=project.id,
        session_id="origin-session",
        session_type="conversation",
        label="派发会话",
        solution_id="app-dev",
        biz_role_id="default",
    )
    task = store.create_task(
        project.id,
        title="处理客户资料",
        status="running",
        assignee_type="user",
        assignee_name="user-assignee",
        assignee_user_id="assignee",
        origin_session_id="origin-session",
    )
    task_url = f"/api/agent-board/projects/{project.id}/board-tasks/{task.id}"

    assignee_response = client.patch(
        task_url,
        headers=_auth("assignee"),
        json={"status": "review"},
    )
    assert assignee_response.status_code == 200, assignee_response.text
    assert assignee_response.json()["status"] == "review"

    dispatcher_response = client.patch(
        task_url,
        headers=_auth("dispatcher"),
        json={"title": "处理客户资料并确认结果"},
    )
    assert dispatcher_response.status_code == 200, dispatcher_response.text
    assert dispatcher_response.json()["title"] == "处理客户资料并确认结果"

    member_response = client.patch(
        task_url,
        headers=_auth("member"),
        json={"status": "done"},
    )
    assert member_response.status_code == 403
    assert member_response.json()["detail"] == "只有任务派发人或被指派人可以更新任务"


class _FakeSession:
    def __init__(self, user_id: str) -> None:
        self.user_id = user_id
        self.shared = False


class _FakeEngine:
    def __init__(self, session: _FakeSession) -> None:
        self._session = session

    def get_session(self, _session_id: str) -> _FakeSession:
        return self._session


def test_cross_member_session_read_only_access(tmp_path: Path) -> None:
    # create_app wires deps so get_agent_board_store() resolves to this app's store
    _make_client(tmp_path)
    for uid in ("alice", "bob", "carol"):
        _ensure_user(uid)
    store = get_agent_board_store()
    project = store.create(
        user_id="alice",
        name="P",
        description="",
        workspace_path="/root/p",
        create_mode="blank",
        member_user_ids=["bob"],
    )
    sid = "sess-alice-0001"
    store.add_session(project.id, sid, "conversation", "", "", "")

    # membership predicate over the session
    assert _is_session_project_member(sid, "bob") is True
    assert _is_session_project_member(sid, "carol") is False

    # a member may read another member's session; a non-member is denied
    engine = _FakeEngine(_FakeSession(user_id="alice"))
    assert _get_readable_session(engine, sid, "alice").user_id == "alice"  # owner
    assert _get_readable_session(engine, sid, "bob").user_id == "alice"  # member read
    with pytest.raises(HTTPException) as exc:
        _get_readable_session(engine, sid, "carol")
    assert exc.value.status_code == 403


def test_project_member_can_resolve_board_project_for_owner_session(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    for uid in ("alice", "bob"):
        _ensure_user(uid)
    store = get_agent_board_store()
    project = store.create(
        user_id="alice",
        name="P",
        description="",
        workspace_path="/root/p-member-project",
        create_mode="blank",
        member_user_ids=["bob"],
    )
    get_engine().session_manager.index.create(
        session_id="alice-session",
        intent="owner session",
        user_id="alice",
        is_persistent=True,
    )
    store.add_session(project.id, "alice-session", "conversation", "owner", "", "")

    response = client.get(
        "/api/agent-board/sessions/alice-session/board-project",
        headers=_auth("bob"),
    )

    assert response.status_code == 200, response.text
    assert response.json()["id"] == project.id


def test_pending_members_stash_and_consume(tmp_path: Path) -> None:
    _make_client(tmp_path)
    store = get_agent_board_store()
    # stash collaborators against a session before the project exists
    store.set_pending_members("sess-hero", ["bob", "carol", "bob"])
    # re-setting replaces the previous stash
    store.set_pending_members("sess-hero", ["bob", "dave"])
    taken = store.take_pending_members("sess-hero")
    assert taken == ["bob", "dave"]
    # consuming clears the stash
    assert store.take_pending_members("sess-hero") == []
    # applied at project creation
    store.set_pending_members("sess-hero2", ["bob"])
    project = store.create(
        user_id="alice",
        name="P",
        description="",
        workspace_path="/root/hero",
        create_mode="local",
        member_user_ids=store.take_pending_members("sess-hero2"),
    )
    assert {m.user_id for m in store.list_members(project.id)} == {"alice", "bob"}


def test_create_project_from_session_keeps_pending_members_when_create_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    client = TestClient(
        create_app(workspace=workspace, skills_path=skills),
        raise_server_exceptions=False,
    )
    for uid in ("alice", "bob"):
        _ensure_user(uid)
    engine = get_engine()
    session_id = engine.create_session("hero project", user_id="alice")
    store = get_agent_board_store()
    store.set_pending_members(session_id, ["bob"])

    def fail_create(*_args: object, **_kwargs: object) -> object:
        raise RuntimeError("boom")

    monkeypatch.setattr(store, "create", fail_create)

    response = client.post(
        "/api/agent-board/projects/from-session",
        headers=_auth("alice"),
        json={"session_id": session_id, "path": "/root/hero-project"},
    )

    assert response.status_code == 500
    assert store.list_pending_members(session_id) == ["bob"]


def test_member_cannot_delete_project(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    for uid in ("alice", "bob"):
        _ensure_user(uid)
    project = get_agent_board_store().create(
        user_id="alice",
        name="P",
        description="",
        workspace_path="/root/p",
        create_mode="blank",
        member_user_ids=["bob"],
    )
    # non-owner member gets 404 on delete (owner-only), project survives
    resp = client.delete(
        f"/api/agent-board/projects/{project.id}", headers=_auth("bob")
    )
    assert resp.status_code == 404
    assert get_agent_board_store().get(project.id) is not None
