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

from blade_agent.host.chat_rooms import ChatRoomMemberExists, ChatRoomStore, Mention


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


def test_create_room_adds_creator_as_member(store: ChatRoomStore) -> None:
    room = store.create_room(name="财务群", created_by="u_owner")

    assert store.is_member(room.id, "u_owner")
    assert [r.id for r in store.list_rooms_for_user("u_owner")] == [room.id]


def test_non_member_sees_no_room(store: ChatRoomStore) -> None:
    room = store.create_room(name="财务群", created_by="u_owner")

    assert not store.is_member(room.id, "u_outsider")
    assert store.list_rooms_for_user("u_outsider") == []


def test_seq_is_monotonic_within_room(store: ChatRoomStore) -> None:
    room = store.create_room(name="群", created_by="u_owner")
    owner = store.find_user_member(room.id, "u_owner")
    assert owner is not None

    seqs = [
        store.append_message(
            room_id=room.id, author_member_id=owner.id, text=f"m{i}"
        ).seq
        for i in range(5)
    ]

    assert seqs == [1, 2, 3, 4, 5]
    assert store.latest_seq(room.id) == 5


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


def test_list_messages_after_is_incremental(store: ChatRoomStore) -> None:
    room = store.create_room(name="群", created_by="u_owner")
    owner = store.find_user_member(room.id, "u_owner")
    assert owner is not None
    for i in range(5):
        store.append_message(room_id=room.id, author_member_id=owner.id, text=f"m{i}")

    tail = store.list_messages(room.id, after=3)

    assert [m.seq for m in tail] == [4, 5]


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


def test_mentions_round_trip(store: ChatRoomStore) -> None:
    room = store.create_room(name="群", created_by="u_owner")
    owner = store.find_user_member(room.id, "u_owner")
    assert owner is not None
    agent_id = _add_agent(store, room.id, "小财")

    stored = store.append_message(
        room_id=room.id,
        author_member_id=owner.id,
        text="@小财 看一下",
        mentions=(Mention(kind="agent", member_id=agent_id),),
    )
    loaded = store.list_messages(room.id, after=0)[-1]

    assert stored.mentions == loaded.mentions == (
        Mention(kind="agent", member_id=agent_id),
    )


def test_removed_member_still_resolves_for_history(store: ChatRoomStore) -> None:
    """移除成员撤销权限，但历史消息的署名必须还能解析出来。"""
    room = store.create_room(name="群", created_by="u_owner")
    member_id = _add_user(store, room.id, "u_bob", "李四")
    store.append_message(room_id=room.id, author_member_id=member_id, text="我发过言")

    assert store.remove_member(member_id) is True

    assert not store.is_member(room.id, "u_bob")
    assert [m.display_name for m in store.list_members(room.id)] != ["李四"]
    resolved = {m.id: m.display_name for m in store.list_members(room.id, include_removed=True)}
    assert resolved[member_id] == "李四"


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


def test_delete_room_removes_members_and_messages(store: ChatRoomStore) -> None:
    room = store.create_room(name="群", created_by="u_owner")
    owner = store.find_user_member(room.id, "u_owner")
    assert owner is not None
    store.append_message(room_id=room.id, author_member_id=owner.id, text="hi")

    assert store.delete_room(room.id) is True

    assert store.get_room(room.id) is None
    assert store.list_members(room.id, include_removed=True) == []
    assert store.list_messages(room.id, after=0) == []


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


# -- 归属：谁拉的就是谁的 ---------------------------------------------------


def test_agent_member_belongs_to_whoever_added_it(store: ChatRoomStore) -> None:
    """智能体成员的 user_id 是拉它进来的人——它的会话、沙盒和 LLM 成本都算这个人的。"""
    room = store.create_room(name="群", created_by="u_alice")
    _add_user(store, room.id, "u_bob", "李四")

    bob_agent = store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="u_bob",
        agent_ref="abr_bob_1",
        display_name="小法",
        added_by="u_bob",
    )

    assert bob_agent.user_id == "u_bob"
    assert bob_agent.is_agent


def test_one_room_holds_agents_from_different_owners(store: ChatRoomStore) -> None:
    room = store.create_room(name="群", created_by="u_alice")
    _add_user(store, room.id, "u_bob", "李四")
    store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="u_alice",
        agent_ref="abr_alice_1",
        display_name="小财",
        added_by="u_alice",
    )
    store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="u_bob",
        agent_ref="abr_bob_1",
        display_name="小法",
        added_by="u_bob",
    )

    owners = {m.display_name: m.user_id for m in store.list_members(room.id) if m.is_agent}

    assert owners == {"小财": "u_alice", "小法": "u_bob"}


def test_same_person_can_hold_several_agents(store: ChatRoomStore) -> None:
    room = store.create_room(name="群", created_by="u_alice")
    for ref, name in (("abr_1", "小财"), ("abr_2", "小法")):
        store.add_member(
            room_id=room.id,
            kind="agent",
            user_id="u_alice",
            agent_ref=ref,
            display_name=name,
            added_by="u_alice",
        )

    agents = [m for m in store.list_members(room.id) if m.is_agent]

    assert sorted(m.agent_ref for m in agents) == ["abr_1", "abr_2"]
    assert {m.user_id for m in agents} == {"u_alice"}


# -- 重复加成员 -------------------------------------------------------------


def test_adding_the_same_user_twice_is_rejected(store: ChatRoomStore) -> None:
    """不挡的话 find_user_member 的查询会在第二次加人之后直接抛 MultipleResultsFound。"""
    room = store.create_room(name="群", created_by="u_owner")
    _add_user(store, room.id, "u_bob", "李四")

    with pytest.raises(ChatRoomMemberExists):
        _add_user(store, room.id, "u_bob", "李四")

    assert store.find_user_member(room.id, "u_bob") is not None


def test_adding_the_same_agent_with_the_same_name_is_rejected(
    store: ChatRoomStore,
) -> None:
    room = store.create_room(name="群", created_by="u_alice")
    kwargs = dict(
        room_id=room.id,
        kind="agent",
        user_id="u_alice",
        agent_ref="abr_1",
        display_name="小财",
        added_by="u_alice",
    )
    store.add_member(**kwargs)

    with pytest.raises(ChatRoomMemberExists):
        store.add_member(**kwargs)


def test_same_name_is_rejected_even_across_owners(store: ChatRoomStore) -> None:
    """名字是加的时候自己起的，所以这条挡得住。

    两个一模一样的成员摆在名单里，谁也分不清该 @ 哪个——归属不同也一样分不清。
    """
    room = store.create_room(name="群", created_by="u_alice")
    _add_user(store, room.id, "u_bob", "李四")
    store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="u_alice",
        agent_ref="abr_alice",
        display_name="助手",
        added_by="u_alice",
    )

    with pytest.raises(ChatRoomMemberExists):
        store.add_member(
            room_id=room.id,
            kind="agent",
            user_id="u_bob",
            agent_ref="abr_bob",
            display_name="助手",
            added_by="u_bob",
        )


def test_same_agent_joins_twice_under_different_names(store: ChatRoomStore) -> None:
    """同一款可以拉多个：两个"财务顾问"分别盯不同的事是正常用法。"""
    room = store.create_room(name="群", created_by="u_alice")
    for nickname in ("盯报销", "盯发票"):
        store.add_member(
            room_id=room.id,
            kind="agent",
            user_id="u_alice",
            agent_ref="abr_1",
            display_name=nickname,
            source_name="小财",
            added_by="u_alice",
        )

    agents = [m for m in store.list_members(room.id) if m.is_agent]

    assert {m.display_name for m in agents} == {"盯报销", "盯发票"}
    # 各是各的成员，但都认得出本来是哪一款。
    assert len({m.id for m in agents}) == 2
    assert {m.source_name for m in agents} == {"小财"}


def test_renaming_frees_the_old_name(store: ChatRoomStore) -> None:
    room = store.create_room(name="群", created_by="u_alice")
    first = store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="u_alice",
        agent_ref="abr_1",
        display_name="助手",
        added_by="u_alice",
    )

    store.rename_member(first.id, "老助手")

    assert not store.name_taken(room.id, "助手")
    assert store.name_taken(room.id, "老助手")


def test_rename_ignores_the_member_being_renamed(store: ChatRoomStore) -> None:
    """改成自己现在的名字不该被自己挡住。"""
    room = store.create_room(name="群", created_by="u_alice")
    member = store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="u_alice",
        agent_ref="abr_1",
        display_name="助手",
        added_by="u_alice",
    )

    assert not store.name_taken(room.id, "助手", exclude_member_id=member.id)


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


# -- 房间只记录发言，不暴露智能体的内部现场 ---------------------------------


def test_public_view_never_exposes_the_agent_session(store: ChatRoomStore) -> None:
    """房间只记录谁说了什么。session_id 泄漏出去就等于打开了"从群里点进别人会话"。"""
    room = store.create_room(name="群", created_by="u_alice")
    store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="u_alice",
        agent_ref="abr_1",
        display_name="小财",
        added_by="u_alice",
        session_id="sess_secret",
    )
    member = next(m for m in store.list_members(room.id) if m.is_agent)

    view = member.public_view()

    assert member.session_id == "sess_secret"
    assert "session_id" not in view
    assert "sess_secret" not in repr(view)


def test_public_view_exposes_owner_so_the_ui_can_say_whose_agent_it_is(
    store: ChatRoomStore,
) -> None:
    room = store.create_room(name="群", created_by="u_alice")
    _add_user(store, room.id, "u_bob", "李四")
    store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="u_bob",
        agent_ref="abr_bob",
        display_name="小法",
        added_by="u_bob",
    )
    member = next(m for m in store.list_members(room.id) if m.is_agent)

    assert member.public_view()["owner_user_id"] == "u_bob"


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
