"""Phase 1 tests: database migration, list_for_injection, scoring, eviction, and dedupe."""

import json
import sqlite3
from pathlib import Path
import threading
from datetime import datetime, timezone, timedelta
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.memory import MemoryStore, dedupe_memories
from blade_agent.host.memory.store import _parse_dedupe_response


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
# Task 8: Database field migration
# ---------------------------------------------------------------------------


class TestDatabaseMigration:
    def test_new_columns_exist(self, memory_store: MemoryStore):
        """New columns last_hit_at, updated_at, disabled exist after init."""
        with memory_store._lock:
            row = memory_store._conn.execute(
                "PRAGMA table_info(memories)"
            ).fetchall()
        col_names = {r[1] for r in row}
        assert "last_hit_at" in col_names
        assert "updated_at" in col_names
        assert "disabled" in col_names

    def test_default_values(self, memory_store: MemoryStore):
        """New fields have correct defaults: disabled=0, last_hit_at/updated_at=NULL."""
        mem_id = memory_store.add("feedback", "test", "s1", user_id="u1")
        with memory_store._lock:
            row = memory_store._conn.execute(
                "SELECT last_hit_at, updated_at, disabled FROM memories WHERE id = ?",
                (mem_id,),
            ).fetchone()
        assert row[0] is None  # last_hit_at
        assert row[1] is None  # updated_at
        assert row[2] == 0     # disabled

    def test_existing_data_survives_migration(self):
        """Data written before migration columns exist is still readable."""
        conn = sqlite3.connect(":memory:")
        conn.execute("PRAGMA journal_mode=WAL")
        threading.Lock()
        # Create table WITHOUT new columns (simulating old schema)
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS memories (
                id             INTEGER PRIMARY KEY AUTOINCREMENT,
                type           TEXT NOT NULL,
                content        TEXT NOT NULL,
                source_session TEXT NOT NULL,
                user_id        TEXT,
                skill_name     TEXT,
                created_at     TEXT NOT NULL,
                hit_count      INTEGER DEFAULT 0
            )
            """
        )
        conn.execute(
            "INSERT INTO memories (type, content, source_session, user_id, created_at)"
            " VALUES ('feedback', 'old data', 's-old', 'u1', '2026-01-01T00:00:00+00:00')"
        )
        conn.commit()

        # Now init MemoryStore which runs migrations
        store = MemoryStore(Path("test.db"), conn=conn)
        memories = store.list_recent(user_id="u1")
        assert len(memories) == 1
        assert memories[0]["content"] == "old data"

    def test_double_init_no_error(self):
        """Running MemoryStore init twice (re-migration) does not raise."""
        conn = sqlite3.connect(":memory:")
        conn.execute("PRAGMA journal_mode=WAL")
        threading.Lock()
        store1 = MemoryStore(Path("test.db"), conn=conn)
        store1.add("feedback", "data", "s1")
        # Second init on same connection — should not raise
        store2 = MemoryStore(Path("test.db"), conn=conn)
        assert store2.count() == 1


# ---------------------------------------------------------------------------
# Task 9: list_for_injection
# ---------------------------------------------------------------------------


class TestListForInjection:
    def test_returns_two_separate_lists(self, memory_store: MemoryStore):
        """list_for_injection returns (skill_memories, general_memories) tuple."""
        memory_store.add("feedback", "通用1", "s1", user_id="u1")
        memory_store.add("feedback", "技能1", "s2", user_id="u1", skill_name="skillA")

        skill, general = memory_store.list_for_injection(
            user_id="u1", skill_name="skillA",
        )
        assert len(skill) == 1
        assert skill[0]["content"] == "技能1"
        assert len(general) == 1
        assert general[0]["content"] == "通用1"

    def test_no_skill_name_returns_general_only(self, memory_store: MemoryStore):
        """When skill_name is None, only general memories returned."""
        memory_store.add("feedback", "通用", "s1", user_id="u1")
        memory_store.add("feedback", "技能", "s2", user_id="u1", skill_name="skillA")

        skill, general = memory_store.list_for_injection(
            user_id="u1", skill_name=None,
        )
        assert len(skill) == 0
        assert len(general) == 1
        assert general[0]["content"] == "通用"

    def test_skill_memories_not_crowded_out(self, memory_store: MemoryStore):
        """Many general memories do not crowd out skill memories."""
        for i in range(25):
            memory_store.add("feedback", f"通用{i}", f"s-g{i}", user_id="u1")
        for i in range(3):
            memory_store.add("feedback", f"技能{i}", f"s-s{i}", user_id="u1", skill_name="X")

        skill, general = memory_store.list_for_injection(
            user_id="u1", skill_name="X", limit=20,
        )
        assert len(skill) == 3
        assert len(general) == 17  # 20 - 3

    def test_other_skill_memories_excluded(self, memory_store: MemoryStore):
        """Memories of skill B do not appear in skill A's result."""
        memory_store.add("feedback", "A记忆", "s1", user_id="u1", skill_name="A")
        memory_store.add("feedback", "B记忆", "s2", user_id="u1", skill_name="B")
        memory_store.add("feedback", "通用", "s3", user_id="u1")

        skill, general = memory_store.list_for_injection(
            user_id="u1", skill_name="A",
        )
        assert len(skill) == 1
        assert skill[0]["content"] == "A记忆"
        # B记忆 should not appear in either list
        all_contents = {m["content"] for m in skill + general}
        assert "B记忆" not in all_contents

    def test_disabled_memories_excluded(self, memory_store: MemoryStore):
        """disabled=1 memories are not returned by list_for_injection."""
        mid = memory_store.add("feedback", "应排除", "s1", user_id="u1")
        _set_field(memory_store, mid, disabled=1)
        memory_store.add("feedback", "应保留", "s2", user_id="u1")

        skill, general = memory_store.list_for_injection(
            user_id="u1", skill_name=None,
        )
        assert len(general) == 1
        assert general[0]["content"] == "应保留"

    def test_disabled_skill_memories_excluded(self, memory_store: MemoryStore):
        """disabled=1 skill memories are not returned."""
        mid = memory_store.add("feedback", "停用技能记忆", "s1", user_id="u1", skill_name="X")
        _set_field(memory_store, mid, disabled=1)
        memory_store.add("feedback", "活跃技能记忆", "s2", user_id="u1", skill_name="X")

        skill, general = memory_store.list_for_injection(
            user_id="u1", skill_name="X",
        )
        assert len(skill) == 1
        assert skill[0]["content"] == "活跃技能记忆"

    def test_user_isolation(self, memory_store: MemoryStore):
        """Memories of user B do not appear in user A's injection."""
        memory_store.add("feedback", "A的记忆", "s1", user_id="uA")
        memory_store.add("feedback", "B的记忆", "s2", user_id="uB")

        skill, general = memory_store.list_for_injection(
            user_id="uA", skill_name=None,
        )
        assert len(general) == 1
        assert general[0]["content"] == "A的记忆"

    def test_score_fields_present(self, memory_store: MemoryStore):
        """Returned dicts include score and new fields."""
        memory_store.add("feedback", "test", "s1", user_id="u1")

        _, general = memory_store.list_for_injection(
            user_id="u1", skill_name=None,
        )
        assert len(general) == 1
        assert "score" in general[0]
        assert "last_hit_at" in general[0]
        assert "updated_at" in general[0]
        assert "disabled" in general[0]


class TestScoringOrder:
    """Verify the composite scoring formula orders memories correctly."""

    def test_high_hit_count_ranks_higher(self, memory_store: MemoryStore):
        """A memory with more hits should rank above one with fewer hits,
        all else being equal."""
        now = datetime.now(timezone.utc).isoformat()
        m1 = memory_store.add("feedback", "低命中", "s1", user_id="u1")
        m2 = memory_store.add("feedback", "高命中", "s2", user_id="u1")
        # Set same created_at so only hit_count differs
        _set_field(memory_store, m1, hit_count=0, created_at=now)
        _set_field(memory_store, m2, hit_count=5, created_at=now)

        _, general = memory_store.list_for_injection(user_id="u1", skill_name=None)
        assert general[0]["content"] == "高命中"

    def test_recent_hit_ranks_higher(self, memory_store: MemoryStore):
        """A recently hit memory should rank above an older-hit memory,
        with same hit_count and created_at."""
        now = datetime.now(timezone.utc)
        base = now.isoformat()
        old_hit = (now - timedelta(days=20)).isoformat()
        recent_hit = (now - timedelta(hours=1)).isoformat()

        m1 = memory_store.add("feedback", "旧命中", "s1", user_id="u1")
        m2 = memory_store.add("feedback", "新命中", "s2", user_id="u1")
        _set_field(memory_store, m1, hit_count=2, created_at=base, last_hit_at=old_hit)
        _set_field(memory_store, m2, hit_count=2, created_at=base, last_hit_at=recent_hit)

        _, general = memory_store.list_for_injection(user_id="u1", skill_name=None)
        assert general[0]["content"] == "新命中"

    def test_hit_count_capped_at_5(self, memory_store: MemoryStore):
        """hit_count beyond 5 should not give additional scoring advantage."""
        now = datetime.now(timezone.utc).isoformat()
        m1 = memory_store.add("feedback", "5次", "s1", user_id="u1")
        m2 = memory_store.add("feedback", "100次", "s2", user_id="u1")
        _set_field(memory_store, m1, hit_count=5, created_at=now)
        _set_field(memory_store, m2, hit_count=100, created_at=now)

        _, general = memory_store.list_for_injection(user_id="u1", skill_name=None)
        # Both should have same hit_count contribution, so scores should be very close
        score_diff = abs(general[0]["score"] - general[1]["score"])
        assert score_diff < 0.01  # essentially equal

    def test_never_hit_uses_two_dimension_fallback(self, memory_store: MemoryStore):
        """A memory with last_hit_at=NULL uses the two-dimension fallback
        (hit_count 0.4 + freshness 0.6) and is not pushed to the bottom."""
        now = datetime.now(timezone.utc)
        # Fresh never-hit memory
        m1 = memory_store.add("feedback", "新未命中", "s1", user_id="u1")
        _set_field(memory_store, m1, hit_count=0, created_at=now.isoformat())

        # Old memory with 1 old hit
        m2 = memory_store.add("feedback", "旧已命中", "s2", user_id="u1")
        old_time = (now - timedelta(days=60)).isoformat()
        _set_field(memory_store, m2, hit_count=1, created_at=old_time, last_hit_at=old_time)

        _, general = memory_store.list_for_injection(user_id="u1", skill_name=None)
        # The fresh never-hit memory should rank above the old rarely-hit one
        assert general[0]["content"] == "新未命中"

    def test_limit_respected(self, memory_store: MemoryStore):
        """list_for_injection respects the limit parameter."""
        for i in range(10):
            memory_store.add("feedback", f"mem{i}", f"s{i}", user_id="u1")

        _, general = memory_store.list_for_injection(
            user_id="u1", skill_name=None, limit=3,
        )
        assert len(general) == 3


# ---------------------------------------------------------------------------
# Task 10: increment_hit_count updates last_hit_at
# ---------------------------------------------------------------------------


class TestIncrementHitCountUpdatesLastHitAt:
    def test_first_hit_sets_last_hit_at(self, memory_store: MemoryStore):
        """After first hit, last_hit_at changes from NULL to a timestamp."""
        mid = memory_store.add("feedback", "test", "s1", user_id="u1")
        # Verify initial state: last_hit_at should be NULL
        with memory_store._lock:
            row = memory_store._conn.execute(
                "SELECT last_hit_at FROM memories WHERE id = ?", (mid,)
            ).fetchone()
        assert row[0] is None

        memory_store.increment_hit_count([mid])

        with memory_store._lock:
            row = memory_store._conn.execute(
                "SELECT hit_count, last_hit_at FROM memories WHERE id = ?", (mid,)
            ).fetchone()
        assert row[0] == 1
        assert row[1] is not None
        # Should be a valid ISO timestamp
        datetime.fromisoformat(row[1])

    def test_multiple_hits_update_last_hit_at(self, memory_store: MemoryStore):
        """Multiple hits update last_hit_at to a later time each time."""
        mid = memory_store.add("feedback", "test", "s1", user_id="u1")

        memory_store.increment_hit_count([mid])
        with memory_store._lock:
            row1 = memory_store._conn.execute(
                "SELECT last_hit_at FROM memories WHERE id = ?", (mid,)
            ).fetchone()
        t1 = row1[0]

        # Tiny delay to ensure different timestamp
        import time
        time.sleep(0.01)

        memory_store.increment_hit_count([mid])
        with memory_store._lock:
            row2 = memory_store._conn.execute(
                "SELECT hit_count, last_hit_at FROM memories WHERE id = ?", (mid,)
            ).fetchone()
        assert row2[0] == 2
        assert row2[1] >= t1  # later or equal

    def test_empty_ids_no_error(self, memory_store: MemoryStore):
        """Calling with empty list does not error or write."""
        memory_store.increment_hit_count([])  # should not raise


# ---------------------------------------------------------------------------
# Task 11: Eviction mechanism
# ---------------------------------------------------------------------------


class TestEviction:
    def test_evict_under_limit_no_op(self, memory_store: MemoryStore):
        """When count <= 100, evict does nothing."""
        for i in range(5):
            memory_store.add("feedback", f"mem{i}", f"s{i}", user_id="u1")
        deleted = memory_store.evict("u1")
        assert deleted == 0
        assert memory_store.count() == 5

    def test_evict_over_limit_trims_to_100(self, memory_store: MemoryStore):
        """When count > 100, evict deletes the lowest-scoring excess."""
        # Temporarily lower the limit for test speed
        original_limit = MemoryStore._EVICTION_LIMIT
        MemoryStore._EVICTION_LIMIT = 10
        try:
            for i in range(15):
                memory_store.add("feedback", f"mem{i}", f"s{i}", user_id="u1")

            # add() already triggers evict, so count should already be <= 10
            memory_store.evict("u1")
            with memory_store._lock:
                count = memory_store._conn.execute(
                    "SELECT COUNT(*) FROM memories WHERE user_id = 'u1' AND disabled = 0"
                ).fetchone()[0]
            assert count == 10
        finally:
            MemoryStore._EVICTION_LIMIT = original_limit

    def test_evict_preserves_disabled(self, memory_store: MemoryStore):
        """Disabled memories are not deleted by eviction, nor do they
        compete for the active limit."""
        original_limit = MemoryStore._EVICTION_LIMIT
        MemoryStore._EVICTION_LIMIT = 5
        try:
            # Add 3 disabled memories
            for i in range(3):
                mid = memory_store.add("feedback", f"disabled{i}", f"sd{i}", user_id="u1")
                _set_field(memory_store, mid, disabled=1)

            # Add 8 active memories (exceeds limit of 5)
            for i in range(8):
                memory_store.add("feedback", f"active{i}", f"sa{i}", user_id="u1")

            with memory_store._lock:
                active = memory_store._conn.execute(
                    "SELECT COUNT(*) FROM memories WHERE user_id = 'u1' AND disabled = 0"
                ).fetchone()[0]
                disabled = memory_store._conn.execute(
                    "SELECT COUNT(*) FROM memories WHERE user_id = 'u1' AND disabled = 1"
                ).fetchone()[0]
            assert active == 5  # trimmed to limit
            assert disabled == 3  # untouched
        finally:
            MemoryStore._EVICTION_LIMIT = original_limit

    def test_evict_does_not_cross_users(self, memory_store: MemoryStore):
        """Eviction for user A does not affect user B."""
        original_limit = MemoryStore._EVICTION_LIMIT
        MemoryStore._EVICTION_LIMIT = 5
        try:
            for i in range(8):
                memory_store.add("feedback", f"A-{i}", f"sa{i}", user_id="uA")
            for i in range(3):
                memory_store.add("feedback", f"B-{i}", f"sb{i}", user_id="uB")

            with memory_store._lock:
                count_a = memory_store._conn.execute(
                    "SELECT COUNT(*) FROM memories WHERE user_id = 'uA'"
                ).fetchone()[0]
                count_b = memory_store._conn.execute(
                    "SELECT COUNT(*) FROM memories WHERE user_id = 'uB'"
                ).fetchone()[0]
            assert count_a == 5
            assert count_b == 3  # untouched
        finally:
            MemoryStore._EVICTION_LIMIT = original_limit

    def test_evict_keeps_highest_scoring(self, memory_store: MemoryStore):
        """Eviction keeps the highest-scoring memories, same order as
        list_for_injection."""
        now = datetime.now(timezone.utc)
        # Add 5 memories (no eviction limit yet — default 100)
        ids = []
        for i in range(5):
            mid = memory_store.add("feedback", f"mem{i}", f"s{i}", user_id="u1")
            ids.append(mid)

        # Give mem4 highest score (high hit_count + recent)
        _set_field(memory_store, ids[4], hit_count=5, created_at=now.isoformat())
        # Give mem3 second highest
        _set_field(memory_store, ids[3], hit_count=3, created_at=now.isoformat())
        # Give mem2 third highest
        _set_field(memory_store, ids[2], hit_count=2, created_at=now.isoformat())

        # Now lower the limit and evict
        original_limit = MemoryStore._EVICTION_LIMIT
        MemoryStore._EVICTION_LIMIT = 3
        try:
            memory_store.evict("u1")

            with memory_store._lock:
                remaining = memory_store._conn.execute(
                    "SELECT id FROM memories WHERE user_id = 'u1' ORDER BY id"
                ).fetchall()
            remaining_ids = {r[0] for r in remaining}
            assert ids[4] in remaining_ids
            assert ids[3] in remaining_ids
            assert ids[2] in remaining_ids
            assert len(remaining_ids) == 3
        finally:
            MemoryStore._EVICTION_LIMIT = original_limit

    def test_add_triggers_eviction(self, memory_store: MemoryStore):
        """add() automatically triggers eviction after insert."""
        original_limit = MemoryStore._EVICTION_LIMIT
        MemoryStore._EVICTION_LIMIT = 5
        try:
            for i in range(7):
                memory_store.add("feedback", f"mem{i}", f"s{i}", user_id="u1")

            with memory_store._lock:
                count = memory_store._conn.execute(
                    "SELECT COUNT(*) FROM memories WHERE user_id = 'u1' AND disabled = 0"
                ).fetchone()[0]
            assert count == 5
        finally:
            MemoryStore._EVICTION_LIMIT = original_limit

    def test_evict_null_user(self, memory_store: MemoryStore):
        """Eviction works for user_id=None bucket."""
        original_limit = MemoryStore._EVICTION_LIMIT
        MemoryStore._EVICTION_LIMIT = 3
        try:
            for i in range(5):
                memory_store.add("feedback", f"anon{i}", f"s{i}")

            with memory_store._lock:
                count = memory_store._conn.execute(
                    "SELECT COUNT(*) FROM memories WHERE user_id IS NULL AND disabled = 0"
                ).fetchone()[0]
            assert count == 3
        finally:
            MemoryStore._EVICTION_LIMIT = original_limit


# ---------------------------------------------------------------------------
# Task 13: find_dedupe_candidates
# ---------------------------------------------------------------------------


class TestFindDedupeCandidates:
    def test_filters_by_user_skill_type(self, memory_store: MemoryStore):
        """Only memories matching user_id + skill_name + type are returned."""
        memory_store.add("feedback", "u1-sA-fb", "s1", user_id="u1", skill_name="A")
        memory_store.add("experience", "u1-sA-exp", "s2", user_id="u1", skill_name="A")
        memory_store.add("feedback", "u1-sB-fb", "s3", user_id="u1", skill_name="B")
        memory_store.add("feedback", "u2-sA-fb", "s4", user_id="u2", skill_name="A")
        memory_store.add("feedback", "u1-gen-fb", "s5", user_id="u1")

        result = memory_store.find_dedupe_candidates(
            user_id="u1", skill_name="A", type="feedback",
        )
        assert len(result) == 1
        assert result[0]["content"] == "u1-sA-fb"

    def test_general_skill_boundary(self, memory_store: MemoryStore):
        """skill_name=None only matches general (NULL) memories."""
        memory_store.add("feedback", "通用", "s1", user_id="u1")
        memory_store.add("feedback", "技能", "s2", user_id="u1", skill_name="X")

        result = memory_store.find_dedupe_candidates(
            user_id="u1", skill_name=None, type="feedback",
        )
        assert len(result) == 1
        assert result[0]["content"] == "通用"

    def test_disabled_excluded(self, memory_store: MemoryStore):
        """disabled=1 memories are not returned."""
        mid = memory_store.add("feedback", "停用", "s1", user_id="u1")
        _set_field(memory_store, mid, disabled=1)
        memory_store.add("feedback", "活跃", "s2", user_id="u1")

        result = memory_store.find_dedupe_candidates(
            user_id="u1", skill_name=None, type="feedback",
        )
        assert len(result) == 1
        assert result[0]["content"] == "活跃"

    def test_ordered_by_created_at_not_score(self, memory_store: MemoryStore):
        """Results are ordered by created_at DESC, not by composite score."""
        now = datetime.now(timezone.utc)
        m1 = memory_store.add("feedback", "旧高分", "s1", user_id="u1")
        m2 = memory_store.add("feedback", "新低分", "s2", user_id="u1")
        # m1: old but high hit_count
        _set_field(memory_store, m1,
                   created_at=(now - timedelta(days=30)).isoformat(),
                   hit_count=10)
        # m2: new but zero hits
        _set_field(memory_store, m2,
                   created_at=now.isoformat(),
                   hit_count=0)

        result = memory_store.find_dedupe_candidates(
            user_id="u1", skill_name=None, type="feedback",
        )
        # Newest first by created_at, regardless of score
        assert result[0]["content"] == "新低分"
        assert result[1]["content"] == "旧高分"

    def test_limit_respected(self, memory_store: MemoryStore):
        """Respects the limit parameter."""
        for i in range(10):
            memory_store.add("feedback", f"mem{i}", f"s{i}", user_id="u1")

        result = memory_store.find_dedupe_candidates(
            user_id="u1", skill_name=None, type="feedback", limit=3,
        )
        assert len(result) == 3

    def test_null_user_boundary(self, memory_store: MemoryStore):
        """user_id=None only matches NULL-user memories."""
        memory_store.add("feedback", "匿名", "s1")
        memory_store.add("feedback", "有主", "s2", user_id="u1")

        result = memory_store.find_dedupe_candidates(
            user_id=None, skill_name=None, type="feedback",
        )
        assert len(result) == 1
        assert result[0]["content"] == "匿名"

    def test_returns_all_fields(self, memory_store: MemoryStore):
        """Returned dicts include all necessary fields for dedup logic."""
        memory_store.add("feedback", "test", "s1", user_id="u1")

        result = memory_store.find_dedupe_candidates(
            user_id="u1", skill_name=None, type="feedback",
        )
        assert len(result) == 1
        mem = result[0]
        for key in ("id", "type", "content", "source_session", "user_id",
                    "skill_name", "created_at", "hit_count", "last_hit_at",
                    "updated_at", "disabled"):
            assert key in mem


# ---------------------------------------------------------------------------
# Task 14: LLM dedupe
# ---------------------------------------------------------------------------


class TestUpdateContent:
    def test_updates_content_and_updated_at(self, memory_store: MemoryStore):
        """update_content changes content and sets updated_at."""
        mid = memory_store.add("feedback", "原始内容", "s1", user_id="u1")

        result = memory_store.update_content(mid, "合并后内容")
        assert result is True

        with memory_store._lock:
            row = memory_store._conn.execute(
                "SELECT content, updated_at, created_at, hit_count, last_hit_at"
                " FROM memories WHERE id = ?",
                (mid,),
            ).fetchone()
        assert row[0] == "合并后内容"
        assert row[1] is not None  # updated_at set
        # created_at preserved
        assert row[2] is not None
        # hit_count and last_hit_at unchanged
        assert row[3] == 0
        assert row[4] is None

    def test_preserves_hit_count_and_last_hit_at(self, memory_store: MemoryStore):
        """update_content does not modify hit_count or last_hit_at."""
        mid = memory_store.add("feedback", "原始", "s1", user_id="u1")
        memory_store.increment_hit_count([mid])

        with memory_store._lock:
            before = memory_store._conn.execute(
                "SELECT hit_count, last_hit_at FROM memories WHERE id = ?", (mid,)
            ).fetchone()

        memory_store.update_content(mid, "更新后")

        with memory_store._lock:
            after = memory_store._conn.execute(
                "SELECT hit_count, last_hit_at FROM memories WHERE id = ?", (mid,)
            ).fetchone()
        assert after[0] == before[0]
        assert after[1] == before[1]


class TestParseDedupe:
    def test_valid_duplicate(self):
        raw = json.dumps([{
            "new_index": 0, "duplicate": True,
            "match_id": 42, "merged_content": "合并内容",
        }])
        result = _parse_dedupe_response(raw, 1)
        assert len(result) == 1
        assert result[0]["duplicate"] is True
        assert result[0]["match_id"] == 42
        assert result[0]["merged_content"] == "合并内容"

    def test_valid_non_duplicate(self):
        raw = json.dumps([{
            "new_index": 0, "duplicate": False,
            "match_id": None, "merged_content": None,
        }])
        result = _parse_dedupe_response(raw, 1)
        assert len(result) == 1
        assert result[0]["duplicate"] is False

    def test_code_fence_stripped(self):
        raw = "```json\n" + json.dumps([{
            "new_index": 0, "duplicate": False,
            "match_id": None, "merged_content": None,
        }]) + "\n```"
        result = _parse_dedupe_response(raw, 1)
        assert len(result) == 1

    def test_invalid_json_returns_empty(self):
        result = _parse_dedupe_response("not json at all", 1)
        assert result == []

    def test_duplicate_missing_match_id_skipped(self):
        """A duplicate=True entry without match_id is dropped."""
        raw = json.dumps([{
            "new_index": 0, "duplicate": True,
            "match_id": None, "merged_content": "something",
        }])
        result = _parse_dedupe_response(raw, 1)
        assert result == []


class TestDedupeMemories:
    @pytest.fixture
    def mock_profile(self):
        from types import SimpleNamespace
        return SimpleNamespace(model="test-model", api_key="k", base_url="http://x")

    @pytest.mark.asyncio
    async def test_returns_empty_when_no_candidates(self, mock_profile):
        """With no candidates, dedupe returns empty (no LLM call)."""
        result = await dedupe_memories(
            mock_profile,
            [{"type": "feedback", "content": "new"}],
            [],
        )
        assert result == []

    @pytest.mark.asyncio
    async def test_returns_empty_when_no_new_memories(self, mock_profile):
        result = await dedupe_memories(
            mock_profile, [],
            [{"id": 1, "type": "feedback", "content": "existing"}],
        )
        assert result == []

    @pytest.mark.asyncio
    async def test_duplicate_detected(self, mock_profile):
        """LLM says duplicate → returns structured result."""
        llm = AsyncMock()
        llm.complete.return_value = {
            "content": json.dumps([{
                "new_index": 0, "duplicate": True,
                "match_id": 5, "merged_content": "合并结果",
            }]),
        }
        result = await dedupe_memories(
            mock_profile,
            [{"type": "feedback", "content": "new mem"}],
            [{"id": 5, "type": "feedback", "content": "old mem"}],
            llm_client=llm,
        )
        assert len(result) == 1
        assert result[0]["duplicate"] is True
        assert result[0]["match_id"] == 5

    @pytest.mark.asyncio
    async def test_llm_failure_returns_empty(self, mock_profile):
        """LLM exception → returns empty list (fallback to add)."""
        llm = AsyncMock()
        llm.complete.side_effect = RuntimeError("timeout")
        result = await dedupe_memories(
            mock_profile,
            [{"type": "feedback", "content": "new"}],
            [{"id": 1, "type": "feedback", "content": "old"}],
            llm_client=llm,
        )
        assert result == []
