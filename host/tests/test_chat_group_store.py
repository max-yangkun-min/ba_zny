from blade_agent.host.sessions.chat_groups import ChatGroupStore
from blade_agent.host.sessions.index import SessionIndex

def test_chat_group_store_and_session_filters(tmp_path):
    index = SessionIndex(tmp_path)
    store = ChatGroupStore(tmp_path)
    group = store.create("user-a", "营销")
    index.create("s1", "标题", user_id="user-a", chat_group_id=group.id)
    index.create("s2", "未归类", user_id="user-a")
    assert [item.id for item in index.list(user_id="user-a", chat_group_id=group.id)] == ["s1"]
    assert [item.id for item in index.list(user_id="user-a", chat_group_id="none")] == ["s2"]

def test_chat_group_owner_is_required(tmp_path):
    index = SessionIndex(tmp_path)
    store = ChatGroupStore(tmp_path)
    group = store.create("user-a", "营销")
    try:
        index.create("s1", "标题", user_id="user-b", chat_group_id=group.id)
    except ValueError:
        pass
    else:
        raise AssertionError("cross-owner group assignment should fail")


def test_chat_group_delete_is_owner_scoped(tmp_path):
    store = ChatGroupStore(tmp_path)
    group = store.create("user-a", "待删除")
    assert not store.delete(group.id, "user-b")
    assert store.get(group.id, "user-a") is not None
    assert store.delete(group.id, "user-a")
    assert store.get(group.id, "user-a") is None
