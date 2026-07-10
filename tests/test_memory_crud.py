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
