from blade_agent.host.sessions.chat_projects import ChatProjectStore
from blade_agent.host.sessions.index import SessionIndex

def test_chat_project_store_and_session_filters(tmp_path):
    index = SessionIndex(tmp_path)
    store = ChatProjectStore(tmp_path)
    project = store.create("user-a", "营销")
    index.create("s1", "标题", user_id="user-a", chat_project_id=project.id)
    index.create("s2", "未归类", user_id="user-a")
    assert [item.id for item in index.list(user_id="user-a", chat_project_id=project.id)] == ["s1"]
    assert [item.id for item in index.list(user_id="user-a", chat_project_id="none")] == ["s2"]

def test_chat_project_owner_is_required(tmp_path):
    index = SessionIndex(tmp_path)
    store = ChatProjectStore(tmp_path)
    project = store.create("user-a", "营销")
    try:
        index.create("s1", "标题", user_id="user-b", chat_project_id=project.id)
    except ValueError:
        pass
    else:
        raise AssertionError("cross-owner project assignment should fail")


def test_chat_project_delete_is_owner_scoped(tmp_path):
    store = ChatProjectStore(tmp_path)
    project = store.create("user-a", "待删除")
    assert not store.delete(project.id, "user-b")
    assert store.get(project.id, "user-a") is not None
    assert store.delete(project.id, "user-a")
    assert store.get(project.id, "user-a") is None
