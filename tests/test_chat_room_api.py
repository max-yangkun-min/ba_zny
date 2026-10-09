"""群聊房间的 REST 行为约定。

重点覆盖：
- 实时广播与历史拉取产出**逐字段相同**的消息形状（本仓库返工最多的一类缺陷）
- 非成员一律 404，不泄漏"这个房间存在"
- 成员视图永远不含 session_id——房间只记录谁说了什么
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.host.runner_port import RunState
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_biz_role_store, get_chat_room_store, get_user_db
from tests._helpers.chat_room import room_wake_model as room_wake_model


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


@pytest.fixture
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, room_wake_model) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    client = TestClient(create_app(workspace=workspace))
    from blade_agent.server.deps import get_engine

    monkeypatch.setattr(
        get_engine().runner, "state",
        AsyncMock(side_effect=lambda sid: RunState(sid)),
    )
    return client


# 邀请要过 ``resolve_member_ids`` 的同组织校验（和看板加成员同一条路），所以测试
# 里的用户必须归属同一个组织，否则加人一律 403。
_TEST_ORG_ID = "test-org"


def _ensure_user(user_id: str) -> None:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, f"user-{user_id}")
    user_db.set_org_ids({user_id: _TEST_ORG_ID})


def _auth(user_id: str) -> dict[str, str]:
    _ensure_user(user_id)
    token = get_current_auth_harness().issue_token(
        sub=user_id, preferred_username=f"user-{user_id}"
    )
    return {"Authorization": f"Bearer {token}"}


def _create_room(client: TestClient, user_id: str, name: str = "财务群") -> str:
    resp = client.post("/api/rooms", json={"name": name}, headers=_auth(user_id))
    assert resp.status_code == 200, resp.text
    return resp.json()["id"]


def _add_user(client: TestClient, room_id: str, actor: str, target: str) -> dict[str, Any]:
    _ensure_user(target)
    resp = client.post(
        f"/api/rooms/{room_id}/members/users",
        json={"user_id": target},
        headers=_auth(actor),
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


def _send(client: TestClient, room_id: str, user_id: str, text: str, **kw: Any) -> dict[str, Any]:
    resp = client.post(
        f"/api/rooms/{room_id}/messages",
        json={"text": text, **kw},
        headers=_auth(user_id),
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


# -- 房间与成员 -------------------------------------------------------------


def test_creator_becomes_a_member_and_sees_the_room(client: TestClient) -> None:
    room_id = _create_room(client, "alice")

    listed = client.get("/api/rooms", headers=_auth("alice")).json()["items"]

    assert [r["id"] for r in listed] == [room_id]


def test_non_member_gets_404_not_403(client: TestClient) -> None:
    """不泄漏"这个房间存在"——房间不存在和不是成员对外必须长得一样。"""
    room_id = _create_room(client, "alice")

    real = client.get(f"/api/rooms/{room_id}", headers=_auth("mallory"))
    fake = client.get("/api/rooms/room_does_not_exist", headers=_auth("mallory"))

    assert real.status_code == 404
    assert fake.status_code == 404
    assert real.json() == fake.json()


def test_non_member_cannot_send_or_read(client: TestClient) -> None:
    room_id = _create_room(client, "alice")

    assert (
        client.post(
            f"/api/rooms/{room_id}/messages",
            json={"text": "混进来了"},
            headers=_auth("mallory"),
        ).status_code
        == 404
    )
    assert (
        client.get(
            f"/api/rooms/{room_id}/messages", headers=_auth("mallory")
        ).status_code
        == 404
    )


def test_added_member_can_read_and_send(client: TestClient) -> None:
    room_id = _create_room(client, "alice")
    _add_user(client, room_id, "alice", "bob")

    _send(client, room_id, "bob", "我进来了")
    items = client.get(f"/api/rooms/{room_id}/messages", headers=_auth("bob")).json()[
        "items"
    ]

    assert [m["text"] for m in items] == ["我进来了"]


def test_adding_the_same_person_twice_is_a_conflict(client: TestClient) -> None:
    room_id = _create_room(client, "alice")
    _add_user(client, room_id, "alice", "bob")
    _ensure_user("bob")

    resp = client.post(
        f"/api/rooms/{room_id}/members/users",
        json={"user_id": "bob"},
        headers=_auth("alice"),
    )

    assert resp.status_code == 409


def test_member_view_never_carries_a_session_id(client: TestClient) -> None:
    """房间只记录谁说了什么；智能体的内部会话标识不能从这里漏出去。"""
    room_id = _create_room(client, "alice")
    get_chat_room_store().add_member(
        room_id=room_id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_1",
        display_name="小财",
        added_by="alice",
        session_id="sess_secret",
    )

    detail = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()
    members = client.get(
        f"/api/rooms/{room_id}/members", headers=_auth("alice")
    ).json()["items"]

    assert "sess_secret" not in repr(detail)
    assert all("session_id" not in m for m in members)


def test_only_creator_deletes_the_room(client: TestClient) -> None:
    room_id = _create_room(client, "alice")
    _add_user(client, room_id, "alice", "bob")

    assert client.delete(f"/api/rooms/{room_id}", headers=_auth("bob")).status_code == 403
    assert client.delete(f"/api/rooms/{room_id}", headers=_auth("alice")).status_code == 200


def test_member_can_remove_themselves(client: TestClient) -> None:
    room_id = _create_room(client, "alice")
    member = _add_user(client, room_id, "alice", "bob")

    resp = client.delete(
        f"/api/rooms/{room_id}/members/{member['id']}", headers=_auth("bob")
    )

    assert resp.status_code == 200
    assert client.get(f"/api/rooms/{room_id}", headers=_auth("bob")).status_code == 404


def test_live_gateway_failure_does_not_restore_revoked_membership(client, monkeypatch):
    from types import SimpleNamespace
    from blade_agent.server import chat_room_socket

    room_id = _create_room(client, "alice")
    member = _add_user(client, room_id, "alice", "bob")
    evict = AsyncMock(side_effect=RuntimeError("gateway unavailable"))
    monkeypatch.setattr(chat_room_socket, "get_socketio_server", lambda: SimpleNamespace(evict_user=evict))
    response = client.delete(f"/api/rooms/{room_id}/members/{member['id']}", headers=_auth("alice"))
    assert response.status_code == 503
    assert "成员已移除" in response.json()["detail"]
    assert client.get(f"/api/rooms/{room_id}", headers=_auth("bob")).status_code == 404
    evict.assert_awaited_once_with(f"chat-room:{room_id}", "bob", room_id)


def test_outsider_cannot_remove_a_member(client: TestClient) -> None:
    room_id = _create_room(client, "alice")
    member = _add_user(client, room_id, "alice", "bob")
    _add_user(client, room_id, "alice", "carol")

    resp = client.delete(
        f"/api/rooms/{room_id}/members/{member['id']}", headers=_auth("carol")
    )

    assert resp.status_code == 403


# -- 消息 -------------------------------------------------------------------


def test_seq_starts_at_one_and_increments(client: TestClient) -> None:
    room_id = _create_room(client, "alice")

    seqs = [_send(client, room_id, "alice", f"m{i}")["seq"] for i in range(3)]

    assert seqs == [1, 2, 3]


def test_author_is_derived_from_the_caller(client: TestClient) -> None:
    """请求体里根本没有作者字段——冒充在这里不是被拒绝，而是无从表达。"""
    room_id = _create_room(client, "alice")
    _add_user(client, room_id, "alice", "bob")

    sent = _send(client, room_id, "bob", "我说的")

    assert sent["author"]["display_name"] == "user-bob"
    assert sent["author"]["owner_user_id"] == "bob"


def test_after_is_incremental(client: TestClient) -> None:
    room_id = _create_room(client, "alice")
    for i in range(5):
        _send(client, room_id, "alice", f"m{i}")

    resp = client.get(
        f"/api/rooms/{room_id}/messages", params={"after": 3}, headers=_auth("alice")
    ).json()

    assert [m["seq"] for m in resp["items"]] == [4, 5]
    assert resp["latest_seq"] == 5


def test_before_pages_backwards_from_the_cursor(client: TestClient) -> None:
    room_id = _create_room(client, "alice")
    for i in range(10):
        _send(client, room_id, "alice", f"m{i}")

    items = client.get(
        f"/api/rooms/{room_id}/messages",
        params={"before": 8, "limit": 3},
        headers=_auth("alice"),
    ).json()["items"]

    assert [m["seq"] for m in items] == [5, 6, 7]


def test_send_response_and_history_fetch_are_field_identical(client: TestClient) -> None:
    """实时通道与历史通道必须逐字段相同——两边各拼一份形状是本仓库最常返工的缺陷。

    这里用发送回执代表实时投影：它和广播推出去的是同一个 view 对象。
    """
    room_id = _create_room(client, "alice")
    agent = get_chat_room_store().add_member(
        room_id=room_id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_1",
        display_name="小财",
        added_by="alice",
    )

    live = _send(
        client,
        room_id,
        "alice",
        "@小财 看一下",
        mentions=[{"kind": "agent", "member_id": agent.id}],
        in_reply_to_seq=None,
    )
    history = client.get(
        f"/api/rooms/{room_id}/messages", headers=_auth("alice")
    ).json()["items"][-1]

    assert live == history


def test_mentions_survive_the_round_trip(client: TestClient) -> None:
    room_id = _create_room(client, "alice")
    agent = get_chat_room_store().add_member(
        room_id=room_id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_1",
        display_name="小财",
        added_by="alice",
    )

    sent = _send(
        client,
        room_id,
        "alice",
        "@小财 这单看一下",
        mentions=[{"kind": "agent", "member_id": agent.id}],
    )

    assert sent["mentions"] == [
        {
            "kind": "agent",
            "member_id": agent.id,
            "display_name": "小财",
            "removed": False,
        }
    ]


def test_mention_of_a_stranger_is_dropped(client: TestClient) -> None:
    """提及靠结构化成员标识，不是文本匹配；不在房间里的标识直接丢掉。"""
    room_id = _create_room(client, "alice")

    sent = _send(
        client,
        room_id,
        "alice",
        "@某人",
        mentions=[{"kind": "user", "member_id": "rm_not_in_this_room"}],
    )

    assert sent["mentions"] == []


def test_prefix_overlapping_names_do_not_both_match(client: TestClient) -> None:
    """``@日本海军`` 不能把「日本」也记成被提及。

    回归：对每个成员各做一次 ``in`` 查询时，短名字是长名字的前缀，两者都会命中——
    长名字优先只决定顺序，不消费已匹配的那一段。结果智能体发一句话把两个都叫醒。
    """
    room_id = _create_room(client, "alice")
    short = _add_user(client, room_id, "alice", "bob")["id"]
    long = _add_user(client, room_id, "alice", "carol")["id"]
    client.patch(
        f"/api/rooms/{room_id}/members/{short}",
        json={"display_name": "日本"},
        headers=_auth("alice"),
    )
    client.patch(
        f"/api/rooms/{room_id}/members/{long}",
        json={"display_name": "日本海军"},
        headers=_auth("alice"),
    )

    sent = _send(client, room_id, "alice", "@日本海军 你来看下")

    assert [m["member_id"] for m in sent["mentions"]] == [long]


def test_both_prefix_overlapping_names_can_be_mentioned_on_purpose(
    client: TestClient,
) -> None:
    """显式分别 @ 两个前缀重叠的名字时，两个都要记上——匹配不能少。"""
    room_id = _create_room(client, "alice")
    short = _add_user(client, room_id, "alice", "bob")["id"]
    long = _add_user(client, room_id, "alice", "carol")["id"]
    client.patch(
        f"/api/rooms/{room_id}/members/{short}",
        json={"display_name": "日本"},
        headers=_auth("alice"),
    )
    client.patch(
        f"/api/rooms/{room_id}/members/{long}",
        json={"display_name": "日本海军"},
        headers=_auth("alice"),
    )

    sent = _send(client, room_id, "alice", "@日本海军 和 @日本 都看下")

    assert sorted(m["member_id"] for m in sent["mentions"]) == sorted([short, long])


def test_removed_member_keeps_their_name_on_old_messages(client: TestClient) -> None:
    """已退出成员发过的消息仍要显示他的名字，不能变成无名氏。"""
    room_id = _create_room(client, "alice")
    member = _add_user(client, room_id, "alice", "bob")
    _send(client, room_id, "bob", "我发过言")
    client.delete(f"/api/rooms/{room_id}/members/{member['id']}", headers=_auth("alice"))

    items = client.get(
        f"/api/rooms/{room_id}/messages", headers=_auth("alice")
    ).json()["items"]

    assert items[-1]["author"]["display_name"] == "user-bob"
    assert items[-1]["author"]["removed"] is True


def test_empty_message_is_rejected(client: TestClient) -> None:
    room_id = _create_room(client, "alice")

    resp = client.post(
        f"/api/rooms/{room_id}/messages", json={"text": ""}, headers=_auth("alice")
    )

    assert resp.status_code == 422


def test_broadcast_failure_does_not_lose_the_message(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """群消息流是事实源；广播只是让在线的人早点看到，丢了也不能影响落库。"""
    import blade_agent.server.chat_room_socket as chat_room_socket

    room_id = _create_room(client, "alice")

    async def boom(*_args: Any, **_kw: Any) -> None:
        raise RuntimeError("socket is down")

    monkeypatch.setattr(chat_room_socket, "broadcast_room_message", boom)

    sent = _send(client, room_id, "alice", "广播挂了也要留下")
    items = client.get(
        f"/api/rooms/{room_id}/messages", headers=_auth("alice")
    ).json()["items"]

    assert sent["seq"] == 1
    assert [m["text"] for m in items] == ["广播挂了也要留下"]


def test_deleting_a_room_takes_its_messages(client: TestClient) -> None:
    room_id = _create_room(client, "alice")
    _send(client, room_id, "alice", "hi")

    client.delete(f"/api/rooms/{room_id}", headers=_auth("alice"))

    assert client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).status_code == 404
    assert get_chat_room_store().list_messages(room_id, after=0) == []


def test_rooms_are_isolated_between_users(client: TestClient) -> None:
    alice_room = _create_room(client, "alice", "alice 的群")
    bob_room = _create_room(client, "bob", "bob 的群")

    alice_rooms = {r["id"] for r in client.get("/api/rooms", headers=_auth("alice")).json()["items"]}
    bob_rooms = {r["id"] for r in client.get("/api/rooms", headers=_auth("bob")).json()["items"]}

    assert alice_rooms == {alice_room}
    assert bob_rooms == {bob_room}


def test_concurrent_sends_do_not_share_a_seq(client: TestClient) -> None:
    """并发写入撞出重复 seq 的话，消费方按 seq 去重就会静默丢消息。"""
    room_id = _create_room(client, "alice")
    store = get_chat_room_store()
    member = store.find_user_member(room_id, "alice")
    assert member is not None

    async def send_all() -> list[int]:
        results = await asyncio.gather(
            *(
                asyncio.to_thread(
                    store.append_message,
                    room_id=room_id,
                    author_member_id=member.id,
                    text=f"m{i}",
                )
                for i in range(10)
            )
        )
        return [m.seq for m in results]

    seqs = asyncio.run(send_all())

    assert sorted(seqs) == list(range(1, 11))


# -- 加智能体 ---------------------------------------------------------------


@pytest.fixture
def stub_agent_session(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """把"为智能体建运行现场"打桩。

    这几条用例要验的是房间成员语义——归属、候选范围、重复拦截、不泄漏会话标识。
    真去建会话会拖进 engine、沙盒和 Blade OS 用户目录，让用例依赖部署环境（本地配了
    Blade OS 就直接挂），而那套链路本身由 ``prod_agent_sessions`` 负责，不该在这里
    重复验证。

    桩记录每次调用，用来断言"确实建了、并且绑到成员行上"这条接线。
    """
    import blade_agent.server.routes.chat_rooms as chat_rooms_routes

    created: list[str] = []

    async def fake(*, engine, record, user_id, bearer_token, intent=None):  # noqa: ANN001, ANN202
        # 每次调用都是一个新会话——同一款智能体拉多个时，每个实例有自己的运行
        # 现场，不共用。按 record.id 生成会造出"两个实例共用一个会话"的假象。
        session_id = f"sess_{record.id}_{len(created)}"
        created.append(session_id)
        return session_id, "prod_agent"

    monkeypatch.setattr(chat_rooms_routes, "create_agent_record_session", fake)
    return created


def _make_agent(user_id: str, name: str) -> str:
    """给某个人造一个 blade-agent（AgentBizRole），返回它的 id。"""
    from blade_agent.server.deps import get_agent_biz_role_store

    record = get_agent_biz_role_store().create(
        user_id=user_id,
        name=name,
        icon="",
        agent_id="",
        solution_id="",
        biz_role_id="",
        agent_template="",
        initial_mode="executing",
        skills=[],
        skills_data={},
        skills_data_raw={},
        init_script="",
        layout_type="default",
        preview_urls=[],
        runtime_provider="bladeai",
        visibility="workspace",
        instructions="",
    )
    return record.id


def test_candidates_only_list_your_own_agents(client: TestClient) -> None:
    """候选范围在服务端定死：把别人的智能体拉进群等于替别人花钱。"""
    room_id = _create_room(client, "alice")
    _add_user(client, room_id, "alice", "bob")
    mine = _make_agent("alice", "小财")
    theirs = _make_agent("bob", "小法")

    items = client.get(
        f"/api/rooms/{room_id}/candidates/agents", headers=_auth("alice")
    ).json()["items"]

    # 通用助手人人可加，不算"自己名下的"；bob 的智能体不该出现。
    own = [c["agent_ref"] for c in items if c["agent_ref"] != "bladeai-general-assistant"]
    assert mine in own
    assert theirs not in own
    assert set(own) == {r.id for r in get_agent_biz_role_store().list_for_user("alice")}


def test_adding_someone_elses_agent_is_refused(client: TestClient) -> None:
    room_id = _create_room(client, "alice")
    _add_user(client, room_id, "alice", "bob")
    bobs_agent = _make_agent("bob", "小法")

    resp = client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": bobs_agent},
        headers=_auth("alice"),
    )

    assert resp.status_code == 404


def test_added_agent_belongs_to_whoever_added_it(client: TestClient, stub_agent_session: list[str]) -> None:
    room_id = _create_room(client, "alice")
    _add_user(client, room_id, "alice", "bob")
    bobs_agent = _make_agent("bob", "小法")

    member = client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": bobs_agent},
        headers=_auth("bob"),
    ).json()

    assert member["kind"] == "agent"
    assert member["display_name"] == "小法"
    # 它跑在 bob 的沙盒里、账单算 bob 的，所以归属必须是 bob 而不是房间创建者。
    assert member["owner_user_id"] == "bob"


def test_added_agent_never_leaks_its_session(client: TestClient, stub_agent_session: list[str]) -> None:
    room_id = _create_room(client, "alice")
    agent_ref = _make_agent("alice", "小财")

    member = client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": agent_ref},
        headers=_auth("alice"),
    ).json()
    detail = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()

    assert "session_id" not in member
    assert all("session_id" not in m for m in detail["members"])


def test_added_agent_actually_gets_a_running_ground(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    """成员视图里看不到会话，不代表没建——它是智能体的运行现场，只是不对房间暴露。"""
    room_id = _create_room(client, "alice")
    agent_ref = _make_agent("alice", "小财")
    client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": agent_ref},
        headers=_auth("alice"),
    )

    stored = next(
        m for m in get_chat_room_store().list_members(room_id) if m.is_agent
    )

    assert stub_agent_session == [stored.session_id]


def test_candidates_keep_agents_already_in_the_room(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    """同一款可以拉多个，所以已经在房间里的仍然是候选。"""
    room_id = _create_room(client, "alice")
    agent_ref = _make_agent("alice", "小财")
    client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": agent_ref},
        headers=_auth("alice"),
    )

    items = client.get(
        f"/api/rooms/{room_id}/candidates/agents", headers=_auth("alice")
    ).json()["items"]

    assert agent_ref in [c["agent_ref"] for c in items]


def test_same_name_is_a_conflict(client: TestClient, stub_agent_session: list[str]) -> None:
    """两个一模一样的成员摆在名单里，谁也分不清该 @ 哪个。"""
    room_id = _create_room(client, "alice")
    agent_ref = _make_agent("alice", "小财")
    body = {"agent_ref": agent_ref}
    assert (
        client.post(
            f"/api/rooms/{room_id}/members/agents", json=body, headers=_auth("alice")
        ).status_code
        == 200
    )

    resp = client.post(
        f"/api/rooms/{room_id}/members/agents", json=body, headers=_auth("alice")
    )

    assert resp.status_code == 409


def test_two_people_may_each_bring_their_own_agent(client: TestClient, stub_agent_session: list[str]) -> None:
    room_id = _create_room(client, "alice")
    _add_user(client, room_id, "alice", "bob")
    client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": _make_agent("alice", "小财")},
        headers=_auth("alice"),
    )
    client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": _make_agent("bob", "小法")},
        headers=_auth("bob"),
    )

    members = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()[
        "members"
    ]
    agents = {m["display_name"]: m["owner_user_id"] for m in members if m["kind"] == "agent"}

    assert agents == {"小财": "alice", "小法": "bob"}


def test_non_member_cannot_list_agent_candidates(client: TestClient) -> None:
    room_id = _create_room(client, "alice")

    resp = client.get(
        f"/api/rooms/{room_id}/candidates/agents", headers=_auth("mallory")
    )

    assert resp.status_code == 404


def test_general_assistant_is_always_offered(client: TestClient) -> None:
    """群里总该有个能问的——通用助手不是谁建的，但人人可加，排在最前。"""
    room_id = _create_room(client, "alice")

    items = client.get(
        f"/api/rooms/{room_id}/candidates/agents", headers=_auth("alice")
    ).json()["items"]

    assert items[0]["agent_ref"] == "bladeai-general-assistant"
    assert items[0]["name"] == "bladeai通用助手"


def test_general_assistant_can_join(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    room_id = _create_room(client, "alice")

    resp = client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": "bladeai-general-assistant"},
        headers=_auth("alice"),
    )
    assert resp.status_code == 200, resp.text
    member = resp.json()

    assert member["kind"] == "agent"
    assert member["display_name"] == "bladeai通用助手"
    assert member["owner_user_id"] == "alice"


def test_same_agent_can_join_twice_under_different_names(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    """两个"财务顾问"分别盯不同的事是正常用法——名字不同就行。"""
    room_id = _create_room(client, "alice")
    agent_ref = _make_agent("alice", "小财")
    for nickname in ("盯报销", "盯发票"):
        resp = client.post(
            f"/api/rooms/{room_id}/members/agents",
            json={"agent_ref": agent_ref, "nickname": nickname},
            headers=_auth("alice"),
        )
        assert resp.status_code == 200, resp.text

    members = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()[
        "members"
    ]
    agents = [m for m in members if m["kind"] == "agent"]

    assert {m["display_name"] for m in agents} == {"盯报销", "盯发票"}
    # 每个实例有自己的运行现场，不共用。
    assert len(set(stub_agent_session)) == 2
    # 都还认得出本来是哪一款。
    assert {m["source_name"] for m in agents} == {"小财"}


def test_two_people_may_each_bring_the_general_assistant(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    """它对每个人是各自的一份——各跑各的沙盒、各算各的账。名字得错开。"""
    room_id = _create_room(client, "alice")
    _add_user(client, room_id, "alice", "bob")
    for who, nickname in (("alice", "助手A"), ("bob", "助手B")):
        resp = client.post(
            f"/api/rooms/{room_id}/members/agents",
            json={"agent_ref": "bladeai-general-assistant", "nickname": nickname},
            headers=_auth(who),
        )
        assert resp.status_code == 200, resp.text

    members = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()[
        "members"
    ]
    owners = sorted(m["owner_user_id"] for m in members if m["kind"] == "agent")

    assert owners == ["alice", "bob"]


def test_running_ground_failure_keeps_its_real_reason(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """建会话失败要带着原因和正确状态码返回，不能被裹成没信息的 500。

    回归：曾经这里有个 ``except Exception`` 兜底，把 ``UserHomeUnavailableError``
    （app.py 有专门的 503 处理器）吞成了 "为智能体建立运行现场失败"，拿到的人
    只能对着这句话猜。
    """
    import blade_agent.server.routes.chat_rooms as chat_rooms_routes
    from blade_agent.host._engine_runtime import UserHomeUnavailableError

    room_id = _create_room(client, "alice")
    agent_ref = _make_agent("alice", "小财")

    async def boom(**_kw: Any) -> None:
        raise UserHomeUnavailableError("用户文件目录尚未就绪，请稍后重试")

    monkeypatch.setattr(chat_rooms_routes, "create_agent_record_session", boom)

    resp = client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": agent_ref},
        headers=_auth("alice"),
    )

    assert resp.status_code == 503
    assert "用户文件目录尚未就绪" in resp.json()["detail"]


def test_duplicate_agent_is_rejected_before_a_session_is_built(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    """撞重复时不能已经建了会话——那会留下一个谁也用不到、还占着沙盒的孤儿。"""
    room_id = _create_room(client, "alice")
    agent_ref = _make_agent("alice", "小财")
    body = {"agent_ref": agent_ref}
    client.post(f"/api/rooms/{room_id}/members/agents", json=body, headers=_auth("alice"))

    resp = client.post(
        f"/api/rooms/{room_id}/members/agents", json=body, headers=_auth("alice")
    )

    assert resp.status_code == 409
    assert len(stub_agent_session) == 1


def test_member_view_carries_the_owner_display_name(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    """界面要显示"谁的智能体"，不能把 user id 摆出来给人看。"""
    room_id = _create_room(client, "alice")
    agent_ref = _make_agent("alice", "小财")
    client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": agent_ref},
        headers=_auth("alice"),
    )

    members = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()[
        "members"
    ]
    agent = next(m for m in members if m["kind"] == "agent")

    assert agent["owner_display_name"] == "user-alice"
    assert agent["owner_user_id"] == "alice"


def test_owner_name_falls_back_to_the_id_when_unresolvable(
    client: TestClient,
) -> None:
    """取不到名字宁可难看（显示 id），也不要空白。"""
    room_id = _create_room(client, "alice")
    get_chat_room_store().add_member(
        room_id=room_id,
        kind="agent",
        user_id="ghost-user",
        agent_ref="abr_x",
        display_name="幽灵",
        added_by="alice",
        session_id="sess_x",
    )

    members = client.get(
        f"/api/rooms/{room_id}/members", headers=_auth("alice")
    ).json()["items"]
    ghost = next(m for m in members if m["display_name"] == "幽灵")

    assert ghost["owner_display_name"] == "ghost-user"


def test_agent_can_join_under_a_nickname(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    """同一个智能体在不同协同空间里可以有不同昵称。"""
    room_id = _create_room(client, "alice")
    agent_ref = _make_agent("alice", "小财")

    member = client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": agent_ref, "nickname": "财务顾问"},
        headers=_auth("alice"),
    ).json()

    assert member["display_name"] == "财务顾问"


def test_blank_nickname_falls_back_to_the_agent_name(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    room_id = _create_room(client, "alice")
    agent_ref = _make_agent("alice", "小财")

    member = client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": agent_ref, "nickname": "   "},
        headers=_auth("alice"),
    ).json()

    assert member["display_name"] == "小财"


def test_nickname_is_a_snapshot_not_a_rename(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    """昵称落在成员行上，不回头改来源——否则会影响这个智能体的其他用途。"""
    from blade_agent.server.deps import get_agent_biz_role_store

    room_id = _create_room(client, "alice")
    agent_ref = _make_agent("alice", "小财")
    client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": agent_ref, "nickname": "财务顾问"},
        headers=_auth("alice"),
    )

    source = get_agent_biz_role_store().get(agent_ref, user_id="alice")

    assert source.name == "小财"


def test_agent_icon_name_never_lands_in_avatar_url(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    """回归：图标名（sparkles / briefcase…）不是图片地址。

    曾经把 record.icon 塞进 avatar_url，前端拿它当 <img src> 去加载，界面上出现一个
    碎图。两者是两回事：avatar_url 只放 URL，图标名走 icon。
    """
    from blade_agent.server.deps import get_agent_biz_role_store

    room_id = _create_room(client, "alice")
    record = get_agent_biz_role_store().create(
        user_id="alice",
        name="小财",
        icon="briefcase",
        agent_id="",
        solution_id="",
        biz_role_id="",
        agent_template="",
        initial_mode="executing",
        skills=[],
        skills_data={},
        skills_data_raw={},
        init_script="",
        layout_type="default",
        preview_urls=[],
        runtime_provider="bladeai",
        visibility="workspace",
        instructions="",
    )

    member = client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": record.id},
        headers=_auth("alice"),
    ).json()

    assert member["icon"] == "briefcase"
    assert member["avatar_url"] == ""


def test_message_author_carries_the_icon(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    """消息气泡也要按图标渲染，所以作者投影里得带上它。"""
    room_id = _create_room(client, "alice")
    get_chat_room_store().add_member(
        room_id=room_id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_1",
        display_name="小财",
        icon="briefcase",
        added_by="alice",
        session_id="sess_x",
    )
    agent = next(m for m in get_chat_room_store().list_members(room_id) if m.is_agent)
    get_chat_room_store().append_message(
        room_id=room_id, author_member_id=agent.id, text="我说的"
    )

    items = client.get(
        f"/api/rooms/{room_id}/messages", headers=_auth("alice")
    ).json()["items"]

    assert items[-1]["author"]["icon"] == "briefcase"


# -- 改名与移除权限 ---------------------------------------------------------


def test_owner_of_an_agent_can_rename_it(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    room_id = _create_room(client, "alice")
    _add_user(client, room_id, "alice", "bob")
    member = client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": _make_agent("bob", "小法"), "nickname": "法务"},
        headers=_auth("bob"),
    ).json()

    resp = client.patch(
        f"/api/rooms/{room_id}/members/{member['id']}",
        json={"display_name": "合规顾问"},
        headers=_auth("bob"),
    )

    assert resp.status_code == 200
    assert resp.json()["display_name"] == "合规顾问"
    # 改的是群内名，原始名还在——不然改完认不出这本来是哪一款。
    assert resp.json()["source_name"] == "小法"


def test_room_creator_can_rename_anyone(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    room_id = _create_room(client, "alice")
    member = _add_user(client, room_id, "alice", "bob")

    resp = client.patch(
        f"/api/rooms/{room_id}/members/{member['id']}",
        json={"display_name": "老王"},
        headers=_auth("alice"),
    )

    assert resp.status_code == 200
    assert resp.json()["display_name"] == "老王"


def test_bystander_cannot_rename(client: TestClient) -> None:
    room_id = _create_room(client, "alice")
    member = _add_user(client, room_id, "alice", "bob")
    _add_user(client, room_id, "alice", "carol")

    resp = client.patch(
        f"/api/rooms/{room_id}/members/{member['id']}",
        json={"display_name": "乱改"},
        headers=_auth("carol"),
    )

    assert resp.status_code == 403


def test_rename_to_a_taken_name_is_rejected(client: TestClient) -> None:
    room_id = _create_room(client, "alice")
    _add_user(client, room_id, "alice", "bob")
    member = _add_user(client, room_id, "alice", "carol")

    resp = client.patch(
        f"/api/rooms/{room_id}/members/{member['id']}",
        json={"display_name": "user-bob"},
        headers=_auth("alice"),
    )

    assert resp.status_code == 409


def test_creator_cannot_be_removed(client: TestClient) -> None:
    """房主走了这个空间就没人能删了——要清理直接删掉整个空间。"""
    room_id = _create_room(client, "alice")
    members = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()[
        "members"
    ]
    creator = next(m for m in members if m["owner_user_id"] == "alice")

    resp = client.delete(
        f"/api/rooms/{room_id}/members/{creator['id']}", headers=_auth("alice")
    )

    assert resp.status_code == 403


def test_agent_owner_can_remove_their_agent(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    room_id = _create_room(client, "alice")
    _add_user(client, room_id, "alice", "bob")
    member = client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": _make_agent("bob", "小法")},
        headers=_auth("bob"),
    ).json()

    resp = client.delete(
        f"/api/rooms/{room_id}/members/{member['id']}", headers=_auth("bob")
    )

    assert resp.status_code == 200


def test_bystander_cannot_remove_someone_elses_agent(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    room_id = _create_room(client, "alice")
    _add_user(client, room_id, "alice", "bob")
    _add_user(client, room_id, "alice", "carol")
    member = client.post(
        f"/api/rooms/{room_id}/members/agents",
        json={"agent_ref": _make_agent("bob", "小法")},
        headers=_auth("bob"),
    ).json()

    resp = client.delete(
        f"/api/rooms/{room_id}/members/{member['id']}", headers=_auth("carol")
    )

    assert resp.status_code == 403


def test_rename_only_touches_this_room(
    client: TestClient, stub_agent_session: list[str]
) -> None:
    """改的只是"这个空间里显示的名字"。

    同一个智能体在别的空间、以及它自己的来源配置，都不受影响——不然在一个群里
    改个称呼会把别处一起改了。
    """
    from blade_agent.server.deps import get_agent_biz_role_store

    agent_ref = _make_agent("alice", "小财")
    room_a = _create_room(client, "alice", "空间A")
    room_b = _create_room(client, "alice", "空间B")
    in_a = client.post(
        f"/api/rooms/{room_a}/members/agents",
        json={"agent_ref": agent_ref},
        headers=_auth("alice"),
    ).json()
    client.post(
        f"/api/rooms/{room_b}/members/agents",
        json={"agent_ref": agent_ref},
        headers=_auth("alice"),
    )

    client.patch(
        f"/api/rooms/{room_a}/members/{in_a['id']}",
        json={"display_name": "盯报销"},
        headers=_auth("alice"),
    )

    a_agent = next(
        m
        for m in client.get(f"/api/rooms/{room_a}", headers=_auth("alice")).json()["members"]
        if m["kind"] == "agent"
    )
    b_agent = next(
        m
        for m in client.get(f"/api/rooms/{room_b}", headers=_auth("alice")).json()["members"]
        if m["kind"] == "agent"
    )

    assert a_agent["display_name"] == "盯报销"
    assert b_agent["display_name"] == "小财"
    assert get_agent_biz_role_store().get(agent_ref, user_id="alice").name == "小财"


def test_rename_relabels_past_messages(client: TestClient) -> None:
    """改完名字，以前说过的话也按新名字署名。

    人改了称呼就是希望以后大家看到新的，留一半旧的更让人困惑；署名本来就是按
    当前成员行解析的。
    """
    room_id = _create_room(client, "alice")
    member = _add_user(client, room_id, "alice", "bob")
    _send(client, room_id, "bob", "我说过一句")

    client.patch(
        f"/api/rooms/{room_id}/members/{member['id']}",
        json={"display_name": "老王"},
        headers=_auth("alice"),
    )
    items = client.get(
        f"/api/rooms/{room_id}/messages", headers=_auth("alice")
    ).json()["items"]

    assert items[-1]["author"]["display_name"] == "老王"


def test_member_view_reports_whether_the_agent_is_working(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """界面上那盏呼吸灯靠这个字段。只是状态，不暴露会话本身。"""
    from blade_agent.server.deps import get_engine

    room_id = _create_room(client, "alice")
    get_chat_room_store().add_member(
        room_id=room_id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_1",
        display_name="小财",
        added_by="alice",
        session_id="sess_busy",
    )
    monkeypatch.setattr(
        get_engine().runner, "state",
        AsyncMock(side_effect=lambda sid: RunState(sid, "run", "running" if sid == "sess_busy" else "created")),
    )

    members = client.get(
        f"/api/rooms/{room_id}/members", headers=_auth("alice")
    ).json()["items"]
    agent = next(m for m in members if m["kind"] == "agent")
    human = next(m for m in members if m["kind"] == "user")

    assert agent["working"] is True
    assert human["working"] is False
    assert "session_id" not in agent


def test_busy_check_failure_reads_as_idle(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """状态取不到就当空闲——一盏永远灭不掉的灯比不显示更糟。"""
    from blade_agent.server.deps import get_engine

    room_id = _create_room(client, "alice")
    get_chat_room_store().add_member(
        room_id=room_id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_1",
        display_name="小财",
        added_by="alice",
        session_id="sess_x",
    )

    async def boom(_sid: str) -> RunState:
        raise RuntimeError("engine busy check exploded")

    monkeypatch.setattr(get_engine().runner, "state", boom)

    members = client.get(
        f"/api/rooms/{room_id}/members", headers=_auth("alice")
    ).json()["items"]

    assert all(m["working"] is False for m in members)


# -- 房间设置 ---------------------------------------------------------------


def test_room_can_be_renamed(client: TestClient) -> None:
    room_id = _create_room(client, "alice", "旧名字")
    _add_user(client, room_id, "alice", "bob")

    # 任何成员都能改——和加人一样是协作设置，只有删除是创建者独有的。
    resp = client.patch(
        f"/api/rooms/{room_id}", json={"name": "中途岛推演"}, headers=_auth("bob")
    )

    assert resp.status_code == 200
    assert resp.json()["name"] == "中途岛推演"


def test_agent_turn_limit_is_configurable(client: TestClient) -> None:
    room_id = _create_room(client, "alice")

    default = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()
    updated = client.patch(
        f"/api/rooms/{room_id}", json={"agent_turn_limit": 120}, headers=_auth("alice")
    ).json()

    assert default["agent_turn_limit"] == 20
    assert updated["agent_turn_limit"] == 120


def test_turn_limit_is_clamped(client: TestClient) -> None:
    """0 会让智能体一句话也说不出来；无上限等于把这道闸门拆了。"""
    room_id = _create_room(client, "alice")

    too_small = client.patch(
        f"/api/rooms/{room_id}", json={"agent_turn_limit": 0}, headers=_auth("alice")
    )
    too_big = client.patch(
        f"/api/rooms/{room_id}", json={"agent_turn_limit": 99999}, headers=_auth("alice")
    )

    assert too_small.status_code == 422
    assert too_big.status_code == 422


def test_room_reports_when_agents_are_paused(client: TestClient) -> None:
    """暂停要看得见——不然只能对着一个突然不说话的协同空间猜。"""
    room_id = _create_room(client, "alice")
    client.patch(
        f"/api/rooms/{room_id}", json={"agent_turn_limit": 2}, headers=_auth("alice")
    )
    store = get_chat_room_store()
    agent = store.add_member(
        room_id=room_id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_1",
        display_name="小财",
        added_by="alice",
        session_id="sess_x",
    )

    before = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()
    for _ in range(2):
        store.append_message(room_id=room_id, author_member_id=agent.id, text="自说自话")
    after = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()

    assert before["agent_paused"] is False
    assert after["agent_paused"] is True
    assert after["agent_messages_since_human"] == 2


def test_a_human_message_resumes_the_agents(client: TestClient) -> None:
    room_id = _create_room(client, "alice")
    client.patch(
        f"/api/rooms/{room_id}", json={"agent_turn_limit": 2}, headers=_auth("alice")
    )
    store = get_chat_room_store()
    agent = store.add_member(
        room_id=room_id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_1",
        display_name="小财",
        added_by="alice",
        session_id="sess_x",
    )
    for _ in range(2):
        store.append_message(room_id=room_id, author_member_id=agent.id, text="自说自话")

    _send(client, room_id, "alice", "我来说一句")
    resumed = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()

    assert resumed["agent_paused"] is False
    assert resumed["agent_messages_since_human"] == 0
