"""房间对智能体的契约接口。

要守住两条：

- **智能体不传 room id**，房间由「会话 → 成员」的绑定推导，所以它不可能说错房间。
- **作者由绑定推导**，请求体里根本没有作者字段——冒充不是被拒绝，是无从表达。
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_chat_room_store, get_user_db
from tests._helpers.chat_room import room_wake_model as room_wake_model


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


@pytest.fixture
def client(tmp_path: Path, room_wake_model) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    return TestClient(create_app(workspace=workspace, skills_path=skills))


def _auth(user_id: str) -> dict[str, str]:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, f"user-{user_id}")
    token = get_current_auth_harness().issue_token(
        sub=user_id, preferred_username=f"user-{user_id}"
    )
    return {"Authorization": f"Bearer {token}"}


def _room_with_agent(owner: str = "alice", session_id: str = "sess_agent"):
    store = get_chat_room_store()
    room = store.create_room(
        name="群", created_by=owner, created_by_display_name=f"user-{owner}"
    )
    agent = store.add_member(
        room_id=room.id,
        kind="agent",
        user_id=owner,
        agent_ref="abr_1",
        display_name="小财",
        added_by=owner,
        session_id=session_id,
    )
    return room.id, agent.id


@pytest.mark.parametrize("answer,should_engage", [("YES", True), ("NO", False)])
def test_room_notification_uses_model_wake_decision(
    client: TestClient, room_wake_model, monkeypatch, answer, should_engage,
) -> None:
    from blade_agent.server import chat_room_agents

    room_id, agent_id = _room_with_agent()
    store = get_chat_room_store()
    human = store.find_user_member(room_id, "alice")
    assert human is not None
    message = store.append_message(room_id=room_id, author_member_id=human.id, text="需要核对发票")
    room_wake_model.answer = answer
    engage = AsyncMock()
    monkeypatch.setattr(chat_room_agents, "_engage", engage)

    async def notify_and_drain():
        await chat_room_agents.notify_room_agents(room_id, message)
        tasks = [task for task in asyncio.all_tasks() if task.get_name().startswith("room-agent:")]
        assert len(tasks) == 1
        await asyncio.gather(*tasks)

    asyncio.run(notify_and_drain())
    assert len(room_wake_model.requests) == 1
    messages = room_wake_model.requests[0]["messages"]
    assert [message["role"] for message in messages] == ["system", "user"]
    assert "需要核对发票" in messages[-1]["content"]
    assert "小财" in messages[-1]["content"]
    assert engage.await_count == int(should_engage)
    if should_engage:
        assert engage.call_args.args[2].id == agent_id


def test_agent_reads_without_knowing_the_room(client: TestClient) -> None:
    room_id, _agent_id = _room_with_agent()
    store = get_chat_room_store()
    human = store.find_user_member(room_id, "alice")
    assert human is not None
    store.append_message(room_id=room_id, author_member_id=human.id, text="在吗")

    resp = client.get(
        "/api/room-agent/messages",
        params={"session_id": "sess_agent"},
        headers=_auth("alice"),
    ).json()

    assert resp["room_id"] == room_id
    assert [m["text"] for m in resp["items"]] == ["在吗"]
    assert resp["latest_seq"] == 1


def test_agent_and_human_read_field_identical_messages(client: TestClient) -> None:
    """人和智能体读的是同一份——两边形状必须逐字段相同。"""
    room_id, _agent_id = _room_with_agent()
    client.post(
        f"/api/rooms/{room_id}/messages", json={"text": "一条消息"}, headers=_auth("alice")
    )

    as_human = client.get(
        f"/api/rooms/{room_id}/messages", headers=_auth("alice")
    ).json()["items"]
    as_agent = client.get(
        "/api/room-agent/messages",
        params={"session_id": "sess_agent"},
        headers=_auth("alice"),
    ).json()["items"]

    assert as_human == as_agent


def test_agent_says_as_itself(client: TestClient) -> None:
    room_id, agent_id = _room_with_agent()

    said = client.post(
        "/api/room-agent/say",
        json={"session_id": "sess_agent", "text": "我看了，差一张发票"},
        headers=_auth("alice"),
    ).json()

    assert said["author"]["member_id"] == agent_id
    assert said["author"]["kind"] == "agent"
    assert said["author"]["display_name"] == "小财"


def test_reply_cursor_is_recorded(client: TestClient) -> None:
    """它读到哪个位置就回的——界面据此标注，排查也有据。"""
    room_id, _agent_id = _room_with_agent()
    client.post(
        f"/api/rooms/{room_id}/messages", json={"text": "问题"}, headers=_auth("alice")
    )

    said = client.post(
        "/api/room-agent/say",
        json={"session_id": "sess_agent", "text": "回答", "in_reply_to_seq": 1},
        headers=_auth("alice"),
    ).json()

    assert said["in_reply_to_seq"] == 1


def test_unknown_session_cannot_speak(client: TestClient) -> None:
    _room_with_agent()

    resp = client.post(
        "/api/room-agent/say",
        json={"session_id": "sess_not_bound", "text": "我是谁"},
        headers=_auth("alice"),
    )

    assert resp.status_code == 404


def test_another_user_cannot_speak_through_someone_elses_agent(
    client: TestClient,
) -> None:
    """凭据和绑定必须同时成立——拿到 session id 也不能替别人的智能体说话。"""
    _room_with_agent(owner="alice")

    resp = client.post(
        "/api/room-agent/say",
        json={"session_id": "sess_agent", "text": "冒充"},
        headers=_auth("mallory"),
    )

    assert resp.status_code == 404


def test_mention_kind_comes_from_the_member_not_the_payload(
    client: TestClient,
) -> None:
    """客户端把 kind 写错时按成员行纠正——写错了界面会把智能体渲染成人。"""
    room_id, agent_id = _room_with_agent()

    said = client.post(
        "/api/room-agent/say",
        json={
            "session_id": "sess_agent",
            "text": "@自己",
            # 故意写错：这是个智能体成员，却声明成 user
            "mentions": [{"kind": "user", "member_id": agent_id}],
        },
        headers=_auth("alice"),
    ).json()

    assert said["mentions"] == [
        {
            "kind": "agent",
            "member_id": agent_id,
            "display_name": "小财",
            "removed": False,
        }
    ]


def test_mention_of_a_stranger_does_not_block_the_message(client: TestClient) -> None:
    """@ 错了人不该让整条话发不出去。"""
    _room_with_agent()

    said = client.post(
        "/api/room-agent/say",
        json={
            "session_id": "sess_agent",
            "text": "说点什么",
            "mentions": [{"kind": "user", "member_id": "rm_not_here"}],
        },
        headers=_auth("alice"),
    ).json()

    assert said["text"] == "说点什么"
    assert said["mentions"] == []


def test_removed_agent_can_no_longer_speak(client: TestClient) -> None:
    _room_with_agent()
    store = get_chat_room_store()
    room_id = store.list_rooms_for_user("alice")[0].id
    agent = next(m for m in store.list_members(room_id) if m.is_agent)
    store.remove_member(agent.id)

    resp = client.post(
        "/api/room-agent/say",
        json={"session_id": "sess_agent", "text": "我还在"},
        headers=_auth("alice"),
    )

    assert resp.status_code == 404


# -- 群文件 -----------------------------------------------------------------


def _upload_as_agent(client: TestClient, name: str, body: bytes, text: str = ""):
    import io

    return client.post(
        "/api/room-agent/files",
        params={"session_id": "sess_agent", **({"text": text} if text else {})},
        files={"file": (name, io.BytesIO(body), "text/plain")},
        headers=_auth("alice"),
    )


def test_agent_puts_a_file_and_the_group_sees_it(client: TestClient) -> None:
    """只存不发的话群里没人知道它做完了，所以文件和消息必须一起出现。"""
    room_id, agent_id = _room_with_agent()

    resp = _upload_as_agent(client, "a.txt", "祝好".encode(), text="写好了")
    assert resp.status_code == 200, resp.text

    files = client.get(f"/api/rooms/{room_id}/files", headers=_auth("alice")).json()[
        "items"
    ]
    messages = client.get(
        f"/api/rooms/{room_id}/messages", headers=_auth("alice")
    ).json()["items"]

    assert [f["name"] for f in files] == ["a.txt"]
    assert messages[-1]["author"]["member_id"] == agent_id
    assert messages[-1]["text"] == "写好了"
    assert messages[-1]["attachments"] == [{"name": "a.txt", "size": len("祝好".encode())}]


def test_agent_lists_and_gets_group_files(client: TestClient) -> None:
    room_id, _agent_id = _room_with_agent()
    client.post(
        f"/api/rooms/{room_id}/files",
        files={"file": ("人给的.txt", b"material", "text/plain")},
        headers=_auth("alice"),
    )

    listed = client.get(
        "/api/room-agent/files",
        params={"session_id": "sess_agent"},
        headers=_auth("alice"),
    ).json()
    fetched = client.get(
        "/api/room-agent/files/人给的.txt",
        params={"session_id": "sess_agent"},
        headers=_auth("alice"),
    )

    assert [f["name"] for f in listed["items"]] == ["人给的.txt"]
    assert fetched.content == b"material"


def test_agent_upload_needs_a_bound_session(client: TestClient) -> None:
    _room_with_agent()

    resp = client.post(
        "/api/room-agent/files",
        params={"session_id": "sess_not_bound"},
        files={"file": ("x.txt", b"x", "text/plain")},
        headers=_auth("alice"),
    )

    assert resp.status_code == 404


def test_agent_cannot_read_files_of_a_room_it_is_not_in(client: TestClient) -> None:
    _room_with_agent(owner="alice")

    resp = client.get(
        "/api/room-agent/files",
        params={"session_id": "sess_agent"},
        headers=_auth("mallory"),
    )

    assert resp.status_code == 404


def test_agent_can_take_the_stage_and_it_announces(client: TestClient) -> None:
    """智能体抢屏和人走同一条路径——没有"智能体不用打招呼"这种单侧差别。"""
    import io

    room_id, agent_id = _room_with_agent()
    client.post(
        "/api/room-agent/files",
        params={"session_id": "sess_agent"},
        files={"file": ("今日要闻.html", io.BytesIO(b"<h1>hi</h1>"), "text/html")},
        headers=_auth("alice"),
    )

    resp = client.post(
        "/api/room-agent/stage",
        json={"session_id": "sess_agent", "file_name": "今日要闻.html"},
        headers=_auth("alice"),
    )
    assert resp.status_code == 200, resp.text

    room = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()
    messages = client.get(
        f"/api/rooms/{room_id}/messages", headers=_auth("alice")
    ).json()["items"]

    assert room["stage"]["file_name"] == "今日要闻.html"
    assert room["stage"]["holder_member_id"] == agent_id
    assert messages[-1]["author"]["member_id"] == agent_id
    assert "今日要闻.html" in messages[-1]["text"]


def test_agent_at_agent_wakes_it(client: TestClient) -> None:
    """智能体 @ 另一个智能体要能触发。

    回归：提及原来只认结构化引用，但智能体没有选人菜单，只能在正文里写 `@名字`，
    于是 mentions 永远是空的，闸门把它当成"没 @ 任何人的智能体消息"全拦了——
    表现是几个智能体在协同空间里各说各的、互相叫不动。
    """
    store = get_chat_room_store()
    room = store.create_room(
        name="推演", created_by="alice", created_by_display_name="user-alice"
    )
    judge = store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_judge",
        display_name="裁判",
        added_by="alice",
        session_id="sess_judge",
    )
    store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_navy",
        display_name="日本海军",
        added_by="alice",
        session_id="sess_navy",
    )

    said = client.post(
        "/api/room-agent/say",
        json={"session_id": "sess_navy", "text": "@裁判 日本海军就位，请推进"},
        headers=_auth("alice"),
    ).json()

    assert [m["member_id"] for m in said["mentions"]] == [judge.id]
    assert said["mentions"][0]["kind"] == "agent"


def test_longer_name_wins_over_a_prefix(client: TestClient) -> None:
    """「@日本海军」不该先命中一个叫「日本」的成员，把剩下半截留在正文里。"""
    store = get_chat_room_store()
    room = store.create_room(
        name="推演", created_by="alice", created_by_display_name="user-alice"
    )
    store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_a",
        display_name="日本",
        added_by="alice",
        session_id="sess_a",
    )
    navy = store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_b",
        display_name="日本海军",
        added_by="alice",
        session_id="sess_b",
    )
    store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_c",
        display_name="裁判",
        added_by="alice",
        session_id="sess_c",
    )

    said = client.post(
        "/api/room-agent/say",
        json={"session_id": "sess_c", "text": "@日本海军 行动"},
        headers=_auth("alice"),
    ).json()

    assert navy.id in [m["member_id"] for m in said["mentions"]]


def test_unknown_name_in_text_is_not_a_mention(client: TestClient) -> None:
    """匹配不上就当没提及，不会凭空造出一个成员。"""
    _room_with_agent()

    said = client.post(
        "/api/room-agent/say",
        json={"session_id": "sess_agent", "text": "@查无此人 在吗"},
        headers=_auth("alice"),
    ).json()

    assert said["mentions"] == []
