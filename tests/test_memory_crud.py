"""Memory store CRUD tests (split from test_memory_phase1.py).

Covers:
- Task 15: MemoryStore CRUD (get, update, delete, batch ops, list_page)
"""

import sqlite3
from pathlib import Path
import threading

import pytest

from blade_agent.host.memory import MemoryStore


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def memory_store() -> MemoryStore:
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA journal_mode=WAL")
    threading.Lock()
    return MemoryStore(Path("test.db"), conn=conn)


def _set_field(store: MemoryStore, mem_id: int, **kwargs: object) -> None:
    """Helper: directly update fields on a memory row for test setup."""
    sets = ", ".join(f"{k} = ?" for k in kwargs)
    vals = list(kwargs.values()) + [mem_id]
    with store._lock:
        store._conn.execute(
            f"UPDATE memories SET {sets} WHERE id = ?",
            vals,
        )
        store._conn.commit()


# ---------------------------------------------------------------------------
# MemoryStore CRUD
# ---------------------------------------------------------------------------


def test_memory_lifecycle_preserves_fields_and_partial_updates(
    memory_store: MemoryStore,
):
    mid = memory_store.add("feedback", "原始内容", "s1", user_id="u1")
    initial = memory_store.get(mid, user_id="u1")
    assert initial is not None
    assert initial["created_at"] is not None
    assert {
        key: initial[key]
        for key in (
            "id",
            "type",
            "content",
            "source_session",
            "user_id",
            "skill_name",
            "hit_count",
            "last_hit_at",
            "updated_at",
            "disabled",
        )
    } == {
        "id": mid,
        "type": "feedback",
        "content": "原始内容",
        "source_session": "s1",
        "user_id": "u1",
        "skill_name": None,
        "hit_count": 0,
        "last_hit_at": None,
        "updated_at": None,
        "disabled": 0,
    }
    assert memory_store.update(
        mid,
        user_id="u1",
        content="更新后",
        type="experience",
        skill_name="skillA",
        disabled=1,
    )
    updated = memory_store.get(mid, user_id="u1")
    assert updated["content"] == "更新后"
    assert updated["type"] == "experience"
    assert updated["skill_name"] == "skillA"
    assert updated["disabled"] == 1
    assert updated["updated_at"] is not None
    assert updated["created_at"] == initial["created_at"]

    assert memory_store.update(mid, user_id="u1", skill_name=None)
    cleared = memory_store.get(mid, user_id="u1")
    assert cleared["skill_name"] is None
    assert {
        key: cleared[key]
        for key in (
            "content",
            "type",
            "disabled",
            "id",
            "source_session",
            "user_id",
            "created_at",
        )
    } == {
        key: updated[key]
        for key in (
            "content",
            "type",
            "disabled",
            "id",
            "source_session",
            "user_id",
            "created_at",
        )
    }
    assert memory_store.delete(mid, user_id="u1")
    assert memory_store.get(mid, user_id="u1") is None


class TestListPage:
    def test_filter_by_skill_name_none(self, memory_store: MemoryStore):
        """skill_name=None filters to general-only."""
        memory_store.add("feedback", "通用", "s1", user_id="u1")
        memory_store.add("feedback", "技能", "s2", user_id="u1", skill_name="X")

        items, total = memory_store.list_page("u1", skill_name=None)
        assert total == 1
        assert items[0]["content"] == "通用"

    def test_filter_by_status_disabled(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "停用", "s1", user_id="u1")
        _set_field(memory_store, mid, disabled=1)
        memory_store.add("feedback", "活跃", "s2", user_id="u1")

        items, total = memory_store.list_page("u1", status="disabled")
        assert total == 1
        assert items[0]["content"] == "停用"

    def test_combined_filters(self, memory_store: MemoryStore):
        expected = memory_store.add(
            "feedback", "Python 技能记忆", "s1", user_id="u1", skill_name="A"
        )
        memory_store.add(
            "experience", "Python 其他类型", "s2", user_id="u1", skill_name="A"
        )
        memory_store.add(
            "feedback", "Python 其他技能", "s3", user_id="u1", skill_name="B"
        )
        memory_store.add("feedback", "其他关键词", "s4", user_id="u1", skill_name="A")
        disabled = memory_store.add(
            "feedback", "Python 已停用", "s5", user_id="u1", skill_name="A"
        )
        _set_field(memory_store, disabled, disabled=1)
        memory_store.add(
            "feedback", "Python 其他用户", "s6", user_id="u2", skill_name="A"
        )

        items, total = memory_store.list_page(
            "u1",
            type="feedback",
            skill_name="A",
            keyword="Python",
            status="active",
        )
        assert total == 1
        assert items[0]["id"] == expected
        assert items[0]["content"] == "Python 技能记忆"

    def test_no_skill_filter_returns_all(self, memory_store: MemoryStore):
        """When skill_name is omitted (sentinel), returns all skills."""
        memory_store.add("feedback", "通用", "s1", user_id="u1")
        memory_store.add("feedback", "技能", "s2", user_id="u1", skill_name="X")

        items, total = memory_store.list_page("u1")
        assert total == 2


class TestUserOverride:
    """一个用户对共享记忆（biz_role/skill_comment）的个人化启停覆盖。

    默认规则：对写它的人自己默认启用（跟自己的记忆一样）；对其他人默认
    **禁用**（opt-in）——共享记忆不会不请自来地进别人的召回/记忆页，得对方
    自己启用过才算数。启用/禁用只影响 override 所属用户，不改写共享行本身。
    """

    def _add_shared(
        self, memory_store: MemoryStore, *, owner_user_id: str = "owner"
    ) -> int:
        return memory_store.add(
            "experience",
            "团队共享经验",
            "s1",
            user_id=owner_user_id,
            record_type="memory",
            scope="biz_role",
            owner="solution:demo/biz_role:coach",
        )

    def test_default_disabled_for_others_enabled_for_author(
        self, memory_store: MemoryStore
    ):
        mid = self._add_shared(memory_store, owner_user_id="author")

        author_candidates = memory_store.list_active_memory_candidates(
            user_id="author",
            scope="biz_role",
            owner="solution:demo/biz_role:coach",
            limit=10,
        )
        assert any(c["id"] == mid for c in author_candidates)

        other_candidates = memory_store.list_active_memory_candidates(
            user_id="viewer",
            scope="biz_role",
            owner="solution:demo/biz_role:coach",
            limit=10,
        )
        assert not any(c["id"] == mid for c in other_candidates)

    def test_opt_in_makes_it_visible_to_that_user_only(self, memory_store: MemoryStore):
        mid = self._add_shared(memory_store, owner_user_id="author")
        memory_store.set_user_override(mid, "viewer", False)

        viewer_candidates = memory_store.list_active_memory_candidates(
            user_id="viewer",
            scope="biz_role",
            owner="solution:demo/biz_role:coach",
            limit=10,
        )
        assert any(c["id"] == mid for c in viewer_candidates)

        # 对没手动开过的第三个用户毫无影响，仍是默认禁用。
        other_candidates = memory_store.list_active_memory_candidates(
            user_id="someone-else",
            scope="biz_role",
            owner="solution:demo/biz_role:coach",
            limit=10,
        )
        assert not any(c["id"] == mid for c in other_candidates)

    def test_opt_out_after_opt_in(self, memory_store: MemoryStore):
        mid = self._add_shared(memory_store, owner_user_id="author")
        memory_store.set_user_override(mid, "viewer", False)
        memory_store.set_user_override(mid, "viewer", True)

        viewer_candidates = memory_store.list_active_memory_candidates(
            user_id="viewer",
            scope="biz_role",
            owner="solution:demo/biz_role:coach",
            limit=10,
        )
        assert not any(c["id"] == mid for c in viewer_candidates)

    def test_author_disable_overrides_others_opt_in(self, memory_store: MemoryStore):
        """作者把共享记忆本身禁用后，别人之前记的"我要订阅"覆盖不能把它救活——
        作者禁用是撤回信号，个人化覆盖只在作者没禁用的前提下才生效（见 #1677
        review：mem0 语义检索场景下作者禁用会删向量，否则召回候选里会出现一条
        没有向量的行）。"""
        mid = self._add_shared(memory_store, owner_user_id="author")
        memory_store.set_user_override(mid, "viewer", False)

        # 订阅生效：viewer 能搜到。
        before = memory_store.list_active_memory_candidates(
            user_id="viewer",
            scope="biz_role",
            owner="solution:demo/biz_role:coach",
            limit=10,
        )
        assert any(c["id"] == mid for c in before)

        # 作者禁用自己的贡献。
        memory_store.update(mid, user_id="author", disabled=1)

        after = memory_store.list_active_memory_candidates(
            user_id="viewer",
            scope="biz_role",
            owner="solution:demo/biz_role:coach",
            limit=10,
        )
        assert not any(c["id"] == mid for c in after)

        # 作者自己看到的也是禁用（不受自己覆盖影响，作者没有覆盖这回事）。
        author_view = memory_store.get_visible(
            mid, user_id="author", shared_scopes=("biz_role",)
        )
        assert bool(author_view["disabled"]) is True

    def test_override_does_not_mutate_base_row(self, memory_store: MemoryStore):
        mid = self._add_shared(memory_store)
        memory_store.set_user_override(mid, "viewer", False)

        # 所有者视角（get，owner-only 语义）拿到的仍是原始未禁用状态。
        owner_view = memory_store.get(mid, user_id="owner")
        assert owner_view["disabled"] is False or owner_view["disabled"] == 0

    def test_get_visible_reflects_effective_disabled_per_user(
        self, memory_store: MemoryStore
    ):
        mid = self._add_shared(memory_store, owner_user_id="author")

        # 没手动开过：默认禁用。
        viewer_view = memory_store.get_visible(
            mid, user_id="viewer", shared_scopes=("biz_role",)
        )
        assert viewer_view is not None
        assert bool(viewer_view["disabled"]) is True

        # 作者本人：默认启用。
        author_view = memory_store.get_visible(
            mid, user_id="author", shared_scopes=("biz_role",)
        )
        assert author_view is not None
        assert bool(author_view["disabled"]) is False

        # 手动开过的用户：启用，且只影响这个用户自己。
        memory_store.set_user_override(mid, "viewer", False)
        viewer_view_after = memory_store.get_visible(
            mid, user_id="viewer", shared_scopes=("biz_role",)
        )
        assert bool(viewer_view_after["disabled"]) is False
        other_view = memory_store.get_visible(
            mid, user_id="someone-else", shared_scopes=("biz_role",)
        )
        assert bool(other_view["disabled"]) is True

    def test_get_visible_denies_private_memory_of_another_user(
        self, memory_store: MemoryStore
    ):
        mid = memory_store.add("feedback", "私有", "s1", user_id="u1")
        assert (
            memory_store.get_visible(
                mid, user_id="u2", shared_scopes=("biz_role", "skill_comment")
            )
            is None
        )

    def test_override_upsert_overwrites_previous_value(self, memory_store: MemoryStore):
        mid = self._add_shared(memory_store)
        memory_store.set_user_override(mid, "viewer", False)
        memory_store.set_user_override(mid, "viewer", True)

        viewer_view = memory_store.get_visible(
            mid, user_id="viewer", shared_scopes=("biz_role",)
        )
        assert bool(viewer_view["disabled"]) is True

    def test_list_page_status_filter_uses_effective_disabled(
        self, memory_store: MemoryStore
    ):
        mid = self._add_shared(memory_store, owner_user_id="author")

        # 默认对 viewer 禁用，所以出现在 disabled 过滤里，不出现在 active 里。
        items, total = memory_store.list_page(
            "viewer",
            include_all_users=False,
            shared_scopes=("biz_role",),
            status="disabled",
        )
        assert total == 1
        assert items[0]["id"] == mid
        assert bool(items[0]["disabled"]) is True

        items_active, total_active = memory_store.list_page(
            "viewer",
            include_all_users=False,
            shared_scopes=("biz_role",),
            status="active",
        )
        assert total_active == 0

        # 手动开启后反过来。
        memory_store.set_user_override(mid, "viewer", False)
        _items, total_active_after = memory_store.list_page(
            "viewer",
            include_all_users=False,
            shared_scopes=("biz_role",),
            status="active",
        )
        assert total_active_after == 1

    def test_include_all_users_ignores_personal_opt_in_state(
        self, memory_store: MemoryStore
    ):
        """MemoryManagerAgent 写入前的去重搜索（include_all_users=True）要看的是
        这条规则本身是不是真的活着，不是触发搜索的这个用户有没有 opt-in 过——
        否则"我还没订阅"会被误判成"团队里没这条规则"，导致重复/冲突写入
        （见 #1677 review）。"""
        mid = self._add_shared(memory_store, owner_user_id="author")

        # viewer 没 opt-in：include_all_users=True 时仍应该被算作"活跃"。
        items, total = memory_store.list_page(
            "viewer",
            include_all_users=True,
            scope="biz_role",
            owner="solution:demo/biz_role:coach",
            status="active",
        )
        assert total == 1
        assert items[0]["id"] == mid
        assert bool(items[0]["disabled"]) is False

        # 作者真的禁用了：include_all_users=True 下应该消失。
        memory_store.update(mid, user_id="author", disabled=1)
        items_after, total_after = memory_store.list_page(
            "viewer",
            include_all_users=True,
            scope="biz_role",
            owner="solution:demo/biz_role:coach",
            status="active",
        )
        assert total_after == 0

    def test_opted_in_skill_comment_is_actually_injected(
        self, memory_store: MemoryStore
    ):
        """记忆页允许任何人为自己启停别人写的技能备注（skill_comment），注入
        侧得跟上——不然用户在页面上点了"启用"、以为对自己的智能体生效了，
        实际 use_skill 时永远收不到这条备注（见 #1677 review）。"""
        mid = memory_store.add(
            "feedback",
            "写 PPT 标题别超过 20 字",
            "s1",
            user_id="author",
            skill_name="frontend-design",
            record_type="skill_comment",
            scope="skill_comment",
            owner="frontend-design",
        )

        # viewer 没 opt-in：不该被注入。
        skill_memories, _general = memory_store.list_for_injection(
            user_id="viewer", skill_name="frontend-design", limit=20
        )
        assert not any(m["id"] == mid for m in skill_memories)

        # viewer opt-in 之后：应该被注入。
        memory_store.set_user_override(mid, "viewer", False)
        skill_memories_after, _general2 = memory_store.list_for_injection(
            user_id="viewer", skill_name="frontend-design", limit=20
        )
        assert any(m["id"] == mid for m in skill_memories_after)

        # 对没 opt-in 过的第三个用户毫无影响。
        skill_memories_other, _general3 = memory_store.list_for_injection(
            user_id="someone-else", skill_name="frontend-design", limit=20
        )
        assert not any(m["id"] == mid for m in skill_memories_other)
