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


def test_delete_rejects_members_and_move_rechecks_owner(tmp_path):
    import pytest

    index = SessionIndex(tmp_path)
    store = ChatGroupStore(tmp_path)
    group = store.create("user-a", "共享")
    index.create("s1", "标题", user_id="user-a", chat_group_id=group.id)
    index.create("s2", "标题", user_id="user-b")
    with pytest.raises(ValueError):
        store.delete(group.id, "user-a")
    with pytest.raises(ValueError):
        index.update_chat_group_id("s2", group.id)
    index.update_chat_group_id("s1", None)
    assert store.delete(group.id, "user-a")
    with pytest.raises(ValueError):
        index.update_chat_group_id("s1", group.id)
    with pytest.raises(ValueError):
        index.create("s3", "标题", user_id="user-a", chat_group_id=group.id)


def test_group_creation_rejects_specialized_builtin_solutions(tmp_path):
    import pytest
    from blade_agent.host.solutions import BuiltinSolutionRef

    index = SessionIndex(tmp_path)
    group = ChatGroupStore(tmp_path).create("user-a", "共享")
    for options in (
        {"solution_ref": BuiltinSolutionRef("app-dev")},
        {"solution_ref": BuiltinSolutionRef("skill_editor")},
    ):
        with pytest.raises(ValueError, match="不能加入工作空间"):
            index.create("s1", "标题", user_id="user-a", chat_group_id=group.id, **options)
        assert index.get("s1") is None


def test_chat_start_rejects_stale_workspace_snapshot(tmp_path):
    import pytest
    from blade_agent.host.sessions import SessionStatus

    index = SessionIndex(tmp_path)
    store = ChatGroupStore(tmp_path)
    a, b = store.create("user", "A"), store.create("user", "B")
    index.create("s1", "接力", user_id="user", chat_group_id=a.id, workspace_path="/root/A")
    index.update_chat_group_id("s1", b.id, workspace_path="/root/B")
    with pytest.raises(ValueError, match="准备期间工作目录或分组已变化"):
        index.update_status("s1", SessionStatus.RUNNING, workspace_snapshot=("/root/A", a.id))
    assert index.get("s1").status == SessionStatus.CREATED
    index.update_status("s1", SessionStatus.RUNNING, workspace_snapshot=("/root/B", b.id))
    with pytest.raises(ValueError, match="运行结束"):
        index.update_chat_group_id("s1", a.id, workspace_path="/root/A")


def test_custom_solution_can_create_and_move_between_owned_groups(tmp_path):
    import pytest
    from blade_agent.host.solutions import SessionSolutionIdentity

    index = SessionIndex(tmp_path)
    store = ChatGroupStore(tmp_path)
    a = store.create("user-a", "A")
    b = store.create("user-a", "B")
    other = store.create("user-b", "Other")
    identity = SessionSolutionIdentity.from_snapshot("app-dev")
    created = index.create("custom", "助手", user_id="user-a", chat_group_id=a.id,
                           solution_identity=identity, biz_role_id="main")
    assert created.solution_identity == identity
    assert created.chat_group_id == a.id
    moved = index.update_chat_group_id("custom", b.id)
    assert moved.chat_group_id == b.id
    assert moved.solution_identity == identity
    with pytest.raises(ValueError):
        index.update_chat_group_id("custom", other.id)
