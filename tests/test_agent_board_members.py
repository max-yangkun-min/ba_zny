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


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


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


def test_assignable_users_lists_same_org_members(tmp_path: Path) -> None:
    """看得见的只有同组织的人，字段齐全。"""
    client = _make_client(tmp_path)
    for uid in ("alice", "bob", "carol"):
        _ensure_user(uid)
    get_user_db().set_org_ids({"alice": "pla", "bob": "pla", "carol": "pla"})
    resp = client.get("/api/agent-board/assignable-users", headers=_auth("alice"))
    assert resp.status_code == 200
    ids = {u["id"] for u in resp.json()}
    assert {"alice", "bob", "carol"} <= ids
    assert all({"id", "username", "avatar_url"} <= set(u) for u in resp.json())


def test_assignable_users_filters_to_same_org(tmp_path: Path) -> None:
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


def test_assignable_users_empty_when_unassigned(tmp_path: Path) -> None:
    """未归属组织 → 空。

    没有组织边界就没有"可以邀请谁"的依据，返回全量等于让任何人邀请任何人。
    这条不再受任何环境变量影响。
    """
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


def test_project_members_and_visibility(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    for uid in ("alice", "bob", "carol", "dave"):
        _ensure_user(uid)
    # 同组织才邀请得动——未归属组织的人现在谁也邀请不了。
    get_user_db().set_org_ids({uid: "pla" for uid in ("alice", "bob", "carol", "dave")})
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


def _fake_session(session_id: str, owner: str, monkeypatch: pytest.MonkeyPatch) -> str:
    """给 pending-members 端点顶一个会话——它只查 index 里的 user_id。"""
    manager = get_engine().session_manager
    monkeypatch.setattr(manager, "_index", {session_id: _FakeSession(owner)})
    return session_id


def _blank_project(owner: str) -> int:
    return get_agent_board_store().create(
        user_id=owner,
        name="p",
        description="",
        workspace_path=f"/root/{owner}-p",
        create_mode="blank",
        member_user_ids=[],
    ).id


class _RosterMember:
    def __init__(self, uid: str, username: str) -> None:
        self.id = uid
        self.username = username
        self.display_name = username
        self.avatar_url = ""


class _Roster:
    def __init__(self, org_id: str, items: list[_RosterMember]) -> None:
        self.org_id = org_id
        self.items = items


def _use_bo_roster(
    monkeypatch: pytest.MonkeyPatch, roster: _Roster
) -> None:
    """切到真实模式，并把 bo 花名册换成给定的假数据。"""
    from blade_agent.server.auth_setup import get_auth
    from blade_agent.server.routes import agent_board

    monkeypatch.setattr(get_auth().config.oauth, "mock", False)

    async def fake_roster(_auth: object, _token: str) -> _Roster:
        return roster

    monkeypatch.setattr(agent_board, "fetch_bo_roster", fake_roster)


def test_add_member_accepts_colleague_who_never_logged_in(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """assignable-users 列得出来的人，就必须加得进项目。

    真实模式下这一串是按 bo 花名册列的，里面的同事可能从没登录过 blade-agent、
    本地 users 表没有行。加成员如果只认本地表，就会出现「界面上明明能选，
    一点添加却报用户不存在」。
    """
    client = _make_client(tmp_path)
    headers = _auth("alice")  # 调用者本地已有
    newcomer = "1e79ed87-f548-43fe-883b-c034c59f06ad"  # 只在 bo 花名册里
    assert get_user_db().get_by_id(newcomer) is None
    _use_bo_roster(
        monkeypatch,
        _Roster("ceshi", [_RosterMember("alice", "alice"), _RosterMember(newcomer, "wcw")]),
    )

    listed = client.get("/api/agent-board/assignable-users", headers=headers)
    assert listed.status_code == 200
    assert newcomer in {u["id"] for u in listed.json()}

    pid = _blank_project("alice")

    added = client.post(
        f"/api/agent-board/projects/{pid}/members",
        json={"user_id": newcomer},
        headers=headers,
    )
    assert added.status_code == 200, added.text
    members = {m["user_id"]: m for m in added.json()}
    assert newcomer in members
    # 名字要来自花名册，不能退化成裸 uuid
    assert members[newcomer]["username"] != newcomer


def test_add_member_provisions_even_without_listing_first(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """不先调 assignable-users 也要能加：这个入口不该依赖前端的调用顺序。"""
    client = _make_client(tmp_path)
    headers = _auth("alice")
    newcomer = "b0b0b0b0-0000-4000-8000-000000000001"
    _use_bo_roster(
        monkeypatch,
        _Roster("ceshi", [_RosterMember("alice", "alice"), _RosterMember(newcomer, "newbie")]),
    )
    pid = _blank_project("alice")
    added = client.post(
        f"/api/agent-board/projects/{pid}/members",
        json={"user_id": newcomer},
        headers=headers,
    )
    assert added.status_code == 200, added.text
    assert newcomer in {m["user_id"] for m in added.json()}


def test_add_member_still_rejects_stranger_outside_roster(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """补建只对花名册里的人生效，不能变成谁都能加。"""
    client = _make_client(tmp_path)
    headers = _auth("alice")
    _use_bo_roster(monkeypatch, _Roster("ceshi", [_RosterMember("alice", "alice")]))
    pid = _blank_project("alice")
    resp = client.post(
        f"/api/agent-board/projects/{pid}/members",
        json={"user_id": "nobody-not-in-roster"},
        headers=headers,
    )
    assert resp.status_code == 404


def test_provisioned_roster_user_keeps_id_after_real_login(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """补建过的人真的登录时必须复用同一个 user_id。

    补建写了 oauth_accounts 链接，登录会通过链接命中同一行。若改成只插 users 行，
    登录会因为 id 已被占用而另起一个新身份，先前加进项目的成员关系就成了孤儿——
    这个用例就是钉住那种改法。
    """
    _make_client(tmp_path)
    sub = "c1c1c1c1-0000-4000-8000-000000000002"
    _use_bo_roster(monkeypatch, _Roster("ceshi", [_RosterMember(sub, "later")]))

    from blade_agent.server.routes._org_directory import provision_roster_users

    user_db = get_user_db()
    provision_roster_users(user_db, _Roster("ceshi", [_RosterMember(sub, "later")]))
    provisioned = user_db.get_by_id(sub)
    assert provisioned is not None

    # 之后本人走登录那条路径
    logged_in = user_db.ensure_casdoor_user(sub, "later")
    assert logged_in.id == provisioned.id == sub


def test_create_project_keeps_never_logged_in_members(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """建项目带成员这条路也要按花名册解析，不能把没登录过的同事静默丢掉。

    这里是静默丢弃而不是报错，比 404 更难发现：调用方拿到的项目看起来建成了，
    只是少了人。
    """
    client = _make_client(tmp_path)
    headers = _auth("alice")
    newcomer = "d0d0d0d0-0000-4000-8000-000000000003"
    _use_bo_roster(
        monkeypatch,
        _Roster("ceshi", [_RosterMember("alice", "alice"), _RosterMember(newcomer, "newbie")]),
    )
    sess = _fake_session("sess-pending", "alice", monkeypatch)
    resp = client.post(
        "/api/agent-board/projects/pending-members",
        json={"session_id": sess, "user_ids": [newcomer]},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["pending_member_count"] == 1


def test_departed_colleague_is_rejected_even_though_local_org_is_stale(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """离职同事不能再被拉进项目。

    本地 org_id 只增不减：``set_org_ids`` 不会清掉花名册里已经消失的人，所以
    离开组织的人本地仍挂着旧 org。写成员如果拿本地缓存判定，这个人就一直加得进来。
    """
    client = _make_client(tmp_path)
    headers = _auth("alice")
    leaver = "e0e0e0e0-0000-4000-8000-000000000004"
    # 第一天：还在花名册里，被补建、落了 org
    _use_bo_roster(
        monkeypatch,
        _Roster("ceshi", [_RosterMember("alice", "alice"), _RosterMember(leaver, "leaver")]),
    )
    client.get("/api/agent-board/assignable-users", headers=headers)
    assert get_user_db().get_by_id(leaver) is not None

    # 第二天：已离职，花名册里没有了——但本地那份 org 还挂着
    _use_bo_roster(monkeypatch, _Roster("ceshi", [_RosterMember("alice", "alice")]))
    assert (get_user_db().get_by_id(leaver).org_id or "") == "ceshi"

    pid = _blank_project("alice")
    resp = client.post(
        f"/api/agent-board/projects/{pid}/members",
        json={"user_id": leaver},
        headers=headers,
    )
    assert resp.status_code == 403, resp.text


def test_roster_id_bound_to_different_local_id_is_still_addable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """casdoor sub 早已绑定到别的本地 id 时，列出来的必须是那个本地 id。

    ``oauth_accounts`` 允许 ``user_id != provider_user_id``。这种情况下
    ``ensure_casdoor_user`` 返回的是既有的本地用户，本地根本不存在以花名册 id
    为主键的行——若还按花名册 id 暴露给界面，选中的人会一路走到「用户不存在」。
    """
    client = _make_client(tmp_path)
    headers = _auth("alice")
    user_db = get_user_db()
    # 造出「本地 id 与 casdoor sub 不一致」的绑定：先占掉 id == sub 这一行（属于别人），
    # 于是这个 sub 登录时拿不到同名主键，只能另起本地 id，绑定就此分叉。
    sub = "f0f0f0f0-0000-4000-8000-000000000005"
    squatter = user_db.create_oauth_user("squatter", user_id=sub)
    assert squatter.id == sub
    legacy = user_db.ensure_casdoor_user(sub, "han")
    assert legacy.id != sub, "这一步没分叉的话，这个用例就没在测它想测的东西"

    _use_bo_roster(
        monkeypatch,
        _Roster("ceshi", [_RosterMember("alice", "alice"), _RosterMember(sub, "han")]),
    )
    listed = client.get("/api/agent-board/assignable-users", headers=headers)
    ids = {u["id"] for u in listed.json()}
    assert legacy.id in ids, "应当暴露本地 id"
    assert sub not in ids, "不应暴露本地并不存在的花名册 id"

    pid = _blank_project("alice")
    resp = client.post(
        f"/api/agent-board/projects/{pid}/members",
        json={"user_id": legacy.id},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    assert legacy.id in {m["user_id"] for m in resp.json()}
