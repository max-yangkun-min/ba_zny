"""Memory store integration and CRUD tests (split from test_memory_phase1.py).

Covers:
- Task 14 integration: finalize_pending_memory_extraction with dedupe
- Task 15: MemoryStore CRUD (get, update, delete, batch ops, list_page)
"""

import sqlite3
from pathlib import Path
import threading
from typing import Any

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
            f"UPDATE memories SET {sets} WHERE id = ?", vals,
        )
        store._conn.commit()


# ---------------------------------------------------------------------------
# Task 14 integration: finalize_pending_memory_extraction with dedupe
# ---------------------------------------------------------------------------


class TestFinalizeWithDedupe:
    """Integration test: finalize_pending_memory_extraction with dedupe."""

    @pytest.fixture
    def memory_store(self) -> MemoryStore:
        conn = sqlite3.connect(":memory:")
        conn.execute("PRAGMA journal_mode=WAL")
        threading.Lock()
        return MemoryStore(Path("test.db"), conn=conn)

    @pytest.mark.asyncio
    async def test_duplicate_updates_existing(self, memory_store: MemoryStore):
        """When LLM says duplicate, existing memory is updated, not a new one added."""
        existing_id = memory_store.add("feedback", "旧内容", "s-old", user_id="u1")
        initial_count = memory_store.count()

        with memory_store._lock:
            original = memory_store._conn.execute(
                "SELECT created_at, hit_count, last_hit_at FROM memories WHERE id = ?",
                (existing_id,),
            ).fetchone()

        # Simulate what engine does: extract → dedupe → write
        new_memories = [{"type": "feedback", "content": "新内容类似旧内容"}]

        # Mock dedupe result: duplicate found
        dedupe_results = [{
            "new_index": 0, "duplicate": True,
            "match_id": existing_id, "merged_content": "合并后的内容",
        }]

        # Apply dedupe results (mimicking engine logic)
        for i, mem in enumerate(new_memories):
            dr = {r["new_index"]: r for r in dedupe_results}.get(i)
            if dr and dr["duplicate"]:
                memory_store.update_content(dr["match_id"], dr["merged_content"])
            else:
                memory_store.add(
                    type=mem["type"], content=mem["content"],
                    source_session="s-new", user_id="u1",
                )

        # No new row added
        assert memory_store.count() == initial_count

        # Existing memory updated
        with memory_store._lock:
            row = memory_store._conn.execute(
                "SELECT content, updated_at, created_at, hit_count, last_hit_at"
                " FROM memories WHERE id = ?",
                (existing_id,),
            ).fetchone()
        assert row[0] == "合并后的内容"
        assert row[1] is not None  # updated_at set
        assert row[2] == original[0]  # created_at preserved
        assert row[3] == original[1]  # hit_count preserved
        assert row[4] == original[2]  # last_hit_at preserved

    @pytest.mark.asyncio
    async def test_non_duplicate_adds_new(self, memory_store: MemoryStore):
        """When LLM says not duplicate, a new memory is added."""
        memory_store.add("feedback", "旧内容", "s-old", user_id="u1")
        initial_count = memory_store.count()

        # Mock: not duplicate
        dedupe_results = [{
            "new_index": 0, "duplicate": False,
            "match_id": None, "merged_content": None,
        }]

        new_memories = [{"type": "feedback", "content": "完全不同的新内容"}]
        for i, mem in enumerate(new_memories):
            dr = {r["new_index"]: r for r in dedupe_results}.get(i)
            if dr and dr["duplicate"]:
                memory_store.update_content(dr["match_id"], dr["merged_content"])
            else:
                memory_store.add(
                    type=mem["type"], content=mem["content"],
                    source_session="s-new", user_id="u1",
                )

        assert memory_store.count() == initial_count + 1

    @pytest.mark.asyncio
    async def test_dedupe_failure_falls_back_to_add(self, memory_store: MemoryStore):
        """When dedupe returns empty (LLM failure), all memories are added."""
        memory_store.add("feedback", "existing", "s-old", user_id="u1")
        initial_count = memory_store.count()

        dedupe_results: list[dict[str, Any]] = []  # empty = failure
        new_memories = [
            {"type": "feedback", "content": "new1"},
            {"type": "feedback", "content": "new2"},
        ]

        for i, mem in enumerate(new_memories):
            dr = {r["new_index"]: r for r in dedupe_results}.get(i)
            if dr and dr["duplicate"]:
                memory_store.update_content(dr["match_id"], dr["merged_content"])
            else:
                memory_store.add(
                    type=mem["type"], content=mem["content"],
                    source_session="s-new", user_id="u1",
                )

        assert memory_store.count() == initial_count + 2

    @pytest.mark.asyncio
    async def test_hallucinated_match_id_rejected(self, memory_store: MemoryStore):
        """A match_id not in the candidate set is rejected — memory is added instead."""
        existing_id = memory_store.add("feedback", "候选记忆", "s-old", user_id="u1")
        initial_count = memory_store.count()

        candidates = memory_store.find_dedupe_candidates(
            user_id="u1", skill_name=None, type="feedback",
        )
        valid_ids = {c["id"] for c in candidates}

        # LLM hallucinates a match_id that doesn't exist in candidates
        dedupe_results = [{
            "new_index": 0, "duplicate": True,
            "match_id": 99999, "merged_content": "幻觉合并",
        }]

        new_memories = [{"type": "feedback", "content": "新记忆"}]
        updated_ids: set[int] = set()
        for i, mem in enumerate(new_memories):
            dr = {r["new_index"]: r for r in dedupe_results}.get(i)
            if (
                dr and dr["duplicate"]
                and dr["match_id"] in valid_ids
                and dr["match_id"] not in updated_ids
            ):
                memory_store.update_content(dr["match_id"], dr["merged_content"])
                updated_ids.add(dr["match_id"])
            else:
                memory_store.add(
                    type=mem["type"], content=mem["content"],
                    source_session="s-new", user_id="u1",
                )

        # Should add new instead of updating hallucinated id
        assert memory_store.count() == initial_count + 1
        # Original memory unchanged
        mem = memory_store.get(existing_id, user_id="u1")
        assert mem["content"] == "候选记忆"

    @pytest.mark.asyncio
    async def test_duplicate_match_id_conflict(self, memory_store: MemoryStore):
        """When two new memories both match the same existing memory,
        only the first updates it; the second is added as new."""
        existing_id = memory_store.add("feedback", "旧记忆", "s-old", user_id="u1")
        initial_count = memory_store.count()

        candidates = memory_store.find_dedupe_candidates(
            user_id="u1", skill_name=None, type="feedback",
        )
        valid_ids = {c["id"] for c in candidates}

        # Both new memories claim to match the same existing one
        dedupe_results = [
            {"new_index": 0, "duplicate": True,
             "match_id": existing_id, "merged_content": "第一次合并"},
            {"new_index": 1, "duplicate": True,
             "match_id": existing_id, "merged_content": "第二次合并（会覆盖）"},
        ]

        new_memories = [
            {"type": "feedback", "content": "新1"},
            {"type": "feedback", "content": "新2"},
        ]
        dedupe_map = {r["new_index"]: r for r in dedupe_results}
        updated_ids: set[int] = set()
        for i, mem in enumerate(new_memories):
            dr = dedupe_map.get(i)
            if (
                dr and dr["duplicate"]
                and dr["match_id"] in valid_ids
                and dr["match_id"] not in updated_ids
            ):
                memory_store.update_content(dr["match_id"], dr["merged_content"])
                updated_ids.add(dr["match_id"])
            else:
                memory_store.add(
                    type=mem["type"], content=mem["content"],
                    source_session="s-new", user_id="u1",
                )

        # First merge applied, second added as new
        assert memory_store.count() == initial_count + 1
        mem = memory_store.get(existing_id, user_id="u1")
        assert mem["content"] == "第一次合并"  # not overwritten by second


# ---------------------------------------------------------------------------
# Task 15: MemoryStore CRUD
# ---------------------------------------------------------------------------


class TestGet:
    def test_get_own_memory(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "my mem", "s1", user_id="u1")
        result = memory_store.get(mid, user_id="u1")
        assert result is not None
        assert result["content"] == "my mem"
        assert result["id"] == mid

    def test_get_other_user_returns_none(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "private", "s1", user_id="u1")
        assert memory_store.get(mid, user_id="u2") is None

    def test_get_nonexistent_returns_none(self, memory_store: MemoryStore):
        assert memory_store.get(99999, user_id="u1") is None

    def test_get_includes_all_fields(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "test", "s1", user_id="u1")
        result = memory_store.get(mid, user_id="u1")
        for key in ("id", "type", "content", "source_session", "user_id",
                    "skill_name", "created_at", "hit_count", "last_hit_at",
                    "updated_at", "disabled"):
            assert key in result


class TestUpdate:
    def test_update_content(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "原始", "s1", user_id="u1")
        ok = memory_store.update(mid, user_id="u1", content="更新后")
        assert ok is True
        mem = memory_store.get(mid, user_id="u1")
        assert mem["content"] == "更新后"
        assert mem["updated_at"] is not None

    def test_update_type(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "test", "s1", user_id="u1")
        memory_store.update(mid, user_id="u1", type="experience")
        mem = memory_store.get(mid, user_id="u1")
        assert mem["type"] == "experience"

    def test_update_skill_name(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "test", "s1", user_id="u1")
        memory_store.update(mid, user_id="u1", skill_name="skillA")
        mem = memory_store.get(mid, user_id="u1")
        assert mem["skill_name"] == "skillA"

    def test_update_skill_name_to_none(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "test", "s1", user_id="u1", skill_name="X")
        memory_store.update(mid, user_id="u1", skill_name=None)
        mem = memory_store.get(mid, user_id="u1")
        assert mem["skill_name"] is None

    def test_update_disabled(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "test", "s1", user_id="u1")
        memory_store.update(mid, user_id="u1", disabled=1)
        mem = memory_store.get(mid, user_id="u1")
        assert mem["disabled"] == 1

    def test_update_cross_user_fails(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "test", "s1", user_id="u1")
        ok = memory_store.update(mid, user_id="u2", content="hacked")
        assert ok is False
        mem = memory_store.get(mid, user_id="u1")
        assert mem["content"] == "test"

    def test_update_no_fields_returns_false(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "test", "s1", user_id="u1")
        ok = memory_store.update(mid, user_id="u1")
        assert ok is False

    def test_update_refreshes_updated_at(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "test", "s1", user_id="u1")
        mem_before = memory_store.get(mid, user_id="u1")
        assert mem_before["updated_at"] is None

        memory_store.update(mid, user_id="u1", content="changed")
        mem_after = memory_store.get(mid, user_id="u1")
        assert mem_after["updated_at"] is not None


class TestDelete:
    def test_delete_own_memory(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "doomed", "s1", user_id="u1")
        ok = memory_store.delete(mid, user_id="u1")
        assert ok is True
        assert memory_store.get(mid, user_id="u1") is None

    def test_delete_cross_user_fails(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "safe", "s1", user_id="u1")
        ok = memory_store.delete(mid, user_id="u2")
        assert ok is False
        assert memory_store.get(mid, user_id="u1") is not None


class TestBatchDelete:
    def test_batch_delete(self, memory_store: MemoryStore):
        ids = [
            memory_store.add("feedback", f"m{i}", f"s{i}", user_id="u1")
            for i in range(3)
        ]
        deleted = memory_store.batch_delete(ids[:2], user_id="u1")
        assert deleted == 2
        assert memory_store.get(ids[0], user_id="u1") is None
        assert memory_store.get(ids[2], user_id="u1") is not None

    def test_batch_delete_cross_user(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "safe", "s1", user_id="u1")
        deleted = memory_store.batch_delete([mid], user_id="u2")
        assert deleted == 0

    def test_batch_delete_empty(self, memory_store: MemoryStore):
        assert memory_store.batch_delete([], user_id="u1") == 0


class TestBatchUpdateDisabled:
    def test_disable_multiple(self, memory_store: MemoryStore):
        ids = [
            memory_store.add("feedback", f"m{i}", f"s{i}", user_id="u1")
            for i in range(3)
        ]
        updated = memory_store.batch_update_disabled(ids[:2], user_id="u1", disabled=1)
        assert updated == 2
        assert memory_store.get(ids[0], user_id="u1")["disabled"] == 1
        assert memory_store.get(ids[1], user_id="u1")["disabled"] == 1
        assert memory_store.get(ids[2], user_id="u1")["disabled"] == 0

    def test_enable_back(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "test", "s1", user_id="u1")
        memory_store.batch_update_disabled([mid], user_id="u1", disabled=1)
        memory_store.batch_update_disabled([mid], user_id="u1", disabled=0)
        assert memory_store.get(mid, user_id="u1")["disabled"] == 0

    def test_cross_user_no_effect(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "test", "s1", user_id="u1")
        updated = memory_store.batch_update_disabled([mid], user_id="u2", disabled=1)
        assert updated == 0
        assert memory_store.get(mid, user_id="u1")["disabled"] == 0

    def test_empty_ids(self, memory_store: MemoryStore):
        assert memory_store.batch_update_disabled([], user_id="u1", disabled=1) == 0


class TestListPage:
    def test_basic_pagination(self, memory_store: MemoryStore):
        for i in range(5):
            memory_store.add("feedback", f"mem{i}", f"s{i}", user_id="u1")

        items, total = memory_store.list_page("u1", limit=2, offset=0)
        assert total == 5
        assert len(items) == 2

        items2, total2 = memory_store.list_page("u1", limit=2, offset=2)
        assert total2 == 5
        assert len(items2) == 2

    def test_filter_by_type(self, memory_store: MemoryStore):
        memory_store.add("feedback", "fb", "s1", user_id="u1")
        memory_store.add("experience", "exp", "s2", user_id="u1")

        items, total = memory_store.list_page("u1", type="feedback")
        assert total == 1
        assert items[0]["type"] == "feedback"

    def test_filter_by_skill_name(self, memory_store: MemoryStore):
        memory_store.add("feedback", "通用", "s1", user_id="u1")
        memory_store.add("feedback", "技能A", "s2", user_id="u1", skill_name="A")

        items, total = memory_store.list_page("u1", skill_name="A")
        assert total == 1
        assert items[0]["content"] == "技能A"

    def test_filter_by_skill_name_none(self, memory_store: MemoryStore):
        """skill_name=None filters to general-only."""
        memory_store.add("feedback", "通用", "s1", user_id="u1")
        memory_store.add("feedback", "技能", "s2", user_id="u1", skill_name="X")

        items, total = memory_store.list_page("u1", skill_name=None)
        assert total == 1
        assert items[0]["content"] == "通用"

    def test_filter_by_keyword(self, memory_store: MemoryStore):
        memory_store.add("feedback", "Python 编码规范", "s1", user_id="u1")
        memory_store.add("feedback", "数据库设计", "s2", user_id="u1")

        items, total = memory_store.list_page("u1", keyword="Python")
        assert total == 1
        assert "Python" in items[0]["content"]

    def test_filter_by_keyword_escapes_like_wildcards(self, memory_store: MemoryStore):
        memory_store.add("feedback", "预算 100% 完成", "s1", user_id="u1")
        memory_store.add("feedback", "预算 1000 完成", "s2", user_id="u1")

        items, total = memory_store.list_page("u1", keyword="100%")
        assert total == 1
        assert items[0]["content"] == "预算 100% 完成"

    def test_filter_by_status_active(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "停用", "s1", user_id="u1")
        _set_field(memory_store, mid, disabled=1)
        memory_store.add("feedback", "活跃", "s2", user_id="u1")

        items, total = memory_store.list_page("u1", status="active")
        assert total == 1
        assert items[0]["content"] == "活跃"

    def test_filter_by_status_disabled(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "停用", "s1", user_id="u1")
        _set_field(memory_store, mid, disabled=1)
        memory_store.add("feedback", "活跃", "s2", user_id="u1")

        items, total = memory_store.list_page("u1", status="disabled")
        assert total == 1
        assert items[0]["content"] == "停用"

    def test_combined_filters(self, memory_store: MemoryStore):
        memory_store.add("feedback", "Python 技能记忆", "s1", user_id="u1", skill_name="A")
        memory_store.add("experience", "Python 经验", "s2", user_id="u1", skill_name="A")
        memory_store.add("feedback", "其他", "s3", user_id="u1")

        items, total = memory_store.list_page(
            "u1", type="feedback", skill_name="A", keyword="Python",
        )
        assert total == 1
        assert items[0]["content"] == "Python 技能记忆"

    def test_user_isolation(self, memory_store: MemoryStore):
        memory_store.add("feedback", "u1的", "s1", user_id="u1")
        memory_store.add("feedback", "u2的", "s2", user_id="u2")

        items, total = memory_store.list_page("u1")
        assert total == 1
        assert items[0]["content"] == "u1的"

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

    def _add_shared(self, memory_store: MemoryStore, *, owner_user_id: str = "owner") -> int:
        return memory_store.add(
            "experience",
            "团队共享经验",
            "s1",
            user_id=owner_user_id,
            record_type="memory",
            scope="biz_role",
            owner="solution:demo/biz_role:coach",
        )

    def test_default_disabled_for_others_enabled_for_author(self, memory_store: MemoryStore):
        mid = self._add_shared(memory_store, owner_user_id="author")

        author_candidates = memory_store.list_active_memory_candidates(
            user_id="author", scope="biz_role", owner="solution:demo/biz_role:coach", limit=10
        )
        assert any(c["id"] == mid for c in author_candidates)

        other_candidates = memory_store.list_active_memory_candidates(
            user_id="viewer", scope="biz_role", owner="solution:demo/biz_role:coach", limit=10
        )
        assert not any(c["id"] == mid for c in other_candidates)

    def test_opt_in_makes_it_visible_to_that_user_only(self, memory_store: MemoryStore):
        mid = self._add_shared(memory_store, owner_user_id="author")
        memory_store.set_user_override(mid, "viewer", False)

        viewer_candidates = memory_store.list_active_memory_candidates(
            user_id="viewer", scope="biz_role", owner="solution:demo/biz_role:coach", limit=10
        )
        assert any(c["id"] == mid for c in viewer_candidates)

        # 对没手动开过的第三个用户毫无影响，仍是默认禁用。
        other_candidates = memory_store.list_active_memory_candidates(
            user_id="someone-else", scope="biz_role", owner="solution:demo/biz_role:coach", limit=10
        )
        assert not any(c["id"] == mid for c in other_candidates)

    def test_opt_out_after_opt_in(self, memory_store: MemoryStore):
        mid = self._add_shared(memory_store, owner_user_id="author")
        memory_store.set_user_override(mid, "viewer", False)
        memory_store.set_user_override(mid, "viewer", True)

        viewer_candidates = memory_store.list_active_memory_candidates(
            user_id="viewer", scope="biz_role", owner="solution:demo/biz_role:coach", limit=10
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
            user_id="viewer", scope="biz_role", owner="solution:demo/biz_role:coach", limit=10
        )
        assert any(c["id"] == mid for c in before)

        # 作者禁用自己的贡献。
        memory_store.update(mid, user_id="author", disabled=1)

        after = memory_store.list_active_memory_candidates(
            user_id="viewer", scope="biz_role", owner="solution:demo/biz_role:coach", limit=10
        )
        assert not any(c["id"] == mid for c in after)

        # 作者自己看到的也是禁用（不受自己覆盖影响，作者没有覆盖这回事）。
        author_view = memory_store.get_visible(mid, user_id="author", shared_scopes=("biz_role",))
        assert bool(author_view["disabled"]) is True

    def test_override_does_not_mutate_base_row(self, memory_store: MemoryStore):
        mid = self._add_shared(memory_store)
        memory_store.set_user_override(mid, "viewer", False)

        # 所有者视角（get，owner-only 语义）拿到的仍是原始未禁用状态。
        owner_view = memory_store.get(mid, user_id="owner")
        assert owner_view["disabled"] is False or owner_view["disabled"] == 0

    def test_get_visible_reflects_effective_disabled_per_user(self, memory_store: MemoryStore):
        mid = self._add_shared(memory_store, owner_user_id="author")

        # 没手动开过：默认禁用。
        viewer_view = memory_store.get_visible(mid, user_id="viewer", shared_scopes=("biz_role",))
        assert viewer_view is not None
        assert bool(viewer_view["disabled"]) is True

        # 作者本人：默认启用。
        author_view = memory_store.get_visible(mid, user_id="author", shared_scopes=("biz_role",))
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

    def test_get_visible_denies_private_memory_of_another_user(self, memory_store: MemoryStore):
        mid = memory_store.add("feedback", "私有", "s1", user_id="u1")
        assert memory_store.get_visible(mid, user_id="u2", shared_scopes=("biz_role", "skill_comment")) is None

    def test_override_upsert_overwrites_previous_value(self, memory_store: MemoryStore):
        mid = self._add_shared(memory_store)
        memory_store.set_user_override(mid, "viewer", False)
        memory_store.set_user_override(mid, "viewer", True)

        viewer_view = memory_store.get_visible(mid, user_id="viewer", shared_scopes=("biz_role",))
        assert bool(viewer_view["disabled"]) is True

    def test_list_page_status_filter_uses_effective_disabled(self, memory_store: MemoryStore):
        mid = self._add_shared(memory_store, owner_user_id="author")

        # 默认对 viewer 禁用，所以出现在 disabled 过滤里，不出现在 active 里。
        items, total = memory_store.list_page(
            "viewer", include_all_users=False, shared_scopes=("biz_role",), status="disabled"
        )
        assert total == 1
        assert items[0]["id"] == mid
        assert bool(items[0]["disabled"]) is True

        items_active, total_active = memory_store.list_page(
            "viewer", include_all_users=False, shared_scopes=("biz_role",), status="active"
        )
        assert total_active == 0

        # 手动开启后反过来。
        memory_store.set_user_override(mid, "viewer", False)
        _items, total_active_after = memory_store.list_page(
            "viewer", include_all_users=False, shared_scopes=("biz_role",), status="active"
        )
        assert total_active_after == 1

    def test_include_all_users_ignores_personal_opt_in_state(self, memory_store: MemoryStore):
        """MemoryManagerAgent 写入前的去重搜索（include_all_users=True）要看的是
        这条规则本身是不是真的活着，不是触发搜索的这个用户有没有 opt-in 过——
        否则"我还没订阅"会被误判成"团队里没这条规则"，导致重复/冲突写入
        （见 #1677 review）。"""
        mid = self._add_shared(memory_store, owner_user_id="author")

        # viewer 没 opt-in：include_all_users=True 时仍应该被算作"活跃"。
        items, total = memory_store.list_page(
            "viewer", include_all_users=True, scope="biz_role",
            owner="solution:demo/biz_role:coach", status="active",
        )
        assert total == 1
        assert items[0]["id"] == mid
        assert bool(items[0]["disabled"]) is False

        # 作者真的禁用了：include_all_users=True 下应该消失。
        memory_store.update(mid, user_id="author", disabled=1)
        items_after, total_after = memory_store.list_page(
            "viewer", include_all_users=True, scope="biz_role",
            owner="solution:demo/biz_role:coach", status="active",
        )
        assert total_after == 0

    def test_opted_in_skill_comment_is_actually_injected(self, memory_store: MemoryStore):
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
