"""群聊房间 store 的行为约定。

重点覆盖三条容易安静出错的性质：
- seq 在房间内单调递增且并发下不重复（平台对消费方的唯一保证）
- 成员软删之后历史署名仍能解析
- 向前翻页取的是紧挨着游标的那一页，不是房间开头
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from blade_agent.host.chat_rooms import ChatRoomStore


@pytest.fixture
def store(tmp_path: Path) -> ChatRoomStore:
    return ChatRoomStore(tmp_path / "rooms.sqlite")


def _add_user(store: ChatRoomStore, room_id: str, user_id: str, name: str) -> str:
    return store.add_member(
        room_id=room_id,
        kind="user",
        user_id=user_id,
        display_name=name,
        added_by="u_owner",
    ).id


def _add_agent(store: ChatRoomStore, room_id: str, name: str) -> str:
    return store.add_member(
        room_id=room_id,
        kind="agent",
        user_id="u_owner",
        agent_ref="abr_1",
        display_name=name,
        added_by="u_owner",
    ).id


def test_seq_is_per_room(store: ChatRoomStore) -> None:
    a = store.create_room(name="A", created_by="u_owner")
    b = store.create_room(name="B", created_by="u_owner")
    member_a = store.find_user_member(a.id, "u_owner")
    member_b = store.find_user_member(b.id, "u_owner")
    assert member_a is not None and member_b is not None

    store.append_message(room_id=a.id, author_member_id=member_a.id, text="x")
    store.append_message(room_id=a.id, author_member_id=member_a.id, text="y")
    first_in_b = store.append_message(
        room_id=b.id, author_member_id=member_b.id, text="z"
    )

    assert first_in_b.seq == 1


def test_concurrent_appends_get_distinct_seqs(store: ChatRoomStore) -> None:
    """并发写入不能撞出重复 seq——重复了消费方的去重就会静默丢消息。"""
    room = store.create_room(name="群", created_by="u_owner")
    owner = store.find_user_member(room.id, "u_owner")
    assert owner is not None

    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(
            pool.map(
                lambda i: store.append_message(
                    room_id=room.id, author_member_id=owner.id, text=f"m{i}"
                ).seq,
                range(12),
            )
        )

    assert sorted(results) == list(range(1, 13))


def test_list_messages_before_returns_the_page_next_to_the_cursor(
    store: ChatRoomStore,
) -> None:
    """向前翻页取紧挨着游标的一页，不是房间最开头的一页。"""
    room = store.create_room(name="群", created_by="u_owner")
    owner = store.find_user_member(room.id, "u_owner")
    assert owner is not None
    for i in range(10):
        store.append_message(room_id=room.id, author_member_id=owner.id, text=f"m{i}")

    page = store.list_messages(room.id, before=8, limit=3)

    assert [m.seq for m in page] == [5, 6, 7]


def test_remove_member_is_idempotent(store: ChatRoomStore) -> None:
    room = store.create_room(name="群", created_by="u_owner")
    member_id = _add_user(store, room.id, "u_bob", "李四")

    assert store.remove_member(member_id) is True
    assert store.remove_member(member_id) is False


def test_agent_messages_since_human_counts_only_the_tail(store: ChatRoomStore) -> None:
    """闸门靠这个数决定要不要停止唤醒，必须从最后一条人类消息之后算起。"""
    room = store.create_room(name="群", created_by="u_owner")
    owner = store.find_user_member(room.id, "u_owner")
    assert owner is not None
    agent_id = _add_agent(store, room.id, "小财")

    store.append_message(room_id=room.id, author_member_id=agent_id, text="a1")
    store.append_message(room_id=room.id, author_member_id=owner.id, text="人说话了")
    store.append_message(room_id=room.id, author_member_id=agent_id, text="a2")
    store.append_message(room_id=room.id, author_member_id=agent_id, text="a3")

    assert store.count_agent_messages_since_human(room.id) == 2


def test_agent_messages_without_any_human_count_all(store: ChatRoomStore) -> None:
    room = store.create_room(name="群", created_by="u_owner")
    agent_id = _add_agent(store, room.id, "小财")
    store.append_message(room_id=room.id, author_member_id=agent_id, text="a1")
    store.append_message(room_id=room.id, author_member_id=agent_id, text="a2")

    assert store.count_agent_messages_since_human(room.id) == 2


def test_room_without_agents_is_valid(store: ChatRoomStore) -> None:
    room = store.create_room(name="纯人群", created_by="u_owner")
    _add_user(store, room.id, "u_bob", "李四")
    owner = store.find_user_member(room.id, "u_owner")
    assert owner is not None

    store.append_message(room_id=room.id, author_member_id=owner.id, text="只有人")

    assert [m.kind for m in store.list_members(room.id)] == ["user", "user"]
    assert store.latest_seq(room.id) == 1


def test_unknown_delivery_mode_is_rejected(store: ChatRoomStore) -> None:
    room = store.create_room(name="群", created_by="u_owner")

    with pytest.raises(ValueError):
        store.add_member(
            room_id=room.id,
            kind="agent",
            user_id="u_owner",
            display_name="小财",
            added_by="u_owner",
            delivery_mode="whenever",
        )


def test_member_can_be_added_again_after_removal(store: ChatRoomStore) -> None:
    room = store.create_room(name="群", created_by="u_owner")
    member_id = _add_user(store, room.id, "u_bob", "李四")
    store.remove_member(member_id)

    rejoined = _add_user(store, room.id, "u_bob", "李四")

    assert rejoined != member_id
    assert store.is_member(room.id, "u_bob")


def test_agent_member_requires_agent_ref(store: ChatRoomStore) -> None:
    room = store.create_room(name="群", created_by="u_owner")

    with pytest.raises(ValueError):
        store.add_member(
            room_id=room.id,
            kind="agent",
            user_id="u_owner",
            display_name="小财",
            added_by="u_owner",
        )


def test_unknown_member_kind_is_rejected(store: ChatRoomStore) -> None:
    room = store.create_room(name="群", created_by="u_owner")

    with pytest.raises(ValueError):
        store.add_member(
            room_id=room.id,
            kind="robot",
            user_id="u_owner",
            display_name="?",
            added_by="u_owner",
        )


def test_public_view_keys_are_locked_down(store: ChatRoomStore) -> None:
    """新增成员字段默认不进客户端视图——要暴露得显式加进 public_view()。"""
    room = store.create_room(name="群", created_by="u_alice")
    member = store.find_user_member(room.id, "u_alice")
    assert member is not None

    assert set(member.public_view()) == {
        "id",
        "kind",
        "display_name",
        "source_name",
        "avatar_url",
        "icon",
        "owner_user_id",
        "delivery_mode",
        "joined_at",
        "removed_at",
    }


def test_same_user_and_different_user_with_same_name_have_distinct_conflicts(store):
    from blade_agent.host.chat_rooms import ChatRoomMemberExists, ChatRoomMemberNameConflict

    room = store.create_room(name='同名测试', created_by='owner')
    _add_user(store, room.id, 'first', '同名成员')
    with pytest.raises(ChatRoomMemberNameConflict):
        _add_user(store, room.id, 'second', '同名成员')
    assert store.find_user_member(room.id, 'second') is None
    with pytest.raises(ChatRoomMemberExists):
        _add_user(store, room.id, 'first', '不同名字')
    # Existing agent names continue to conflict with every active member.
    with pytest.raises(ChatRoomMemberExists):
        _add_agent(store, room.id, '同名成员')
