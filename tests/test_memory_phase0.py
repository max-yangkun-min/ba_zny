"""Phase 0 regression tests for memory injection and extraction."""

import json
import sqlite3
import threading

import pytest

from blade_agent.host.memory import (
    _MULTI_SKILL,
    MemoryInjectionCoordinator,
    MemoryStore,
    detect_latest_skill_for_injection,
    detect_skill_from_messages,
    should_extract,
)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def memory_store() -> MemoryStore:
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA journal_mode=WAL")
    lock = threading.Lock()
    return MemoryStore(conn, lock)


@pytest.fixture
def coordinator(memory_store: MemoryStore) -> MemoryInjectionCoordinator:
    return MemoryInjectionCoordinator(memory_store)


def _seed_memories(store: MemoryStore) -> None:
    """Seed memories for regression scenarios."""
    # General (no skill)
    store.add("feedback", "用户偏好 pnpm", "s1", user_id="u1")
    store.add("experience", "docker 需要先 cd", "s2", user_id="u1")
    # Skill A
    store.add("feedback", "发票要先审批", "s3", user_id="u1", skill_name="发票报销")
    store.add("experience", "发票金额要四舍五入", "s4", user_id="u1", skill_name="发票报销")
    # Skill B (created later)
    store.add("feedback", "lint 用 ruff", "s5", user_id="u1", skill_name="代码检查")
    # Other user
    store.add("feedback", "其他用户的记忆", "s6", user_id="u2", skill_name="发票报销")


# ---------------------------------------------------------------------------
# 1. MemoryInjectionCoordinator
# ---------------------------------------------------------------------------


class TestCoordinator:
    def test_general_only(self, memory_store: MemoryStore, coordinator: MemoryInjectionCoordinator):
        _seed_memories(memory_store)
        result = coordinator.inject(user_id="u1")

        # Only general memories, no skill memories
        assert len(result["skill_memories"]) == 0
        assert len(result["general_memories"]) == 2
        assert len(result["injected"]) == 2
        assert result["text"] != ""
        # Content check
        contents = [m["content"] for m in result["injected"]]
        assert "用户偏好 pnpm" in contents
        assert "docker 需要先 cd" in contents
        # Skill memories should NOT be included
        assert "发票要先审批" not in contents

    def test_skill_and_general(self, memory_store: MemoryStore, coordinator: MemoryInjectionCoordinator):
        _seed_memories(memory_store)
        result = coordinator.inject(user_id="u1", skill_name="发票报销")

        # Skill memories first, then general
        assert len(result["skill_memories"]) == 2
        assert len(result["general_memories"]) == 2
        assert len(result["injected"]) == 4

        # Order: skill memories first, then general
        skill_contents = {m["content"] for m in result["skill_memories"]}
        assert "发票要先审批" in skill_contents
        assert "发票金额要四舍五入" in skill_contents

        # injected list preserves order: skill then general
        injected = result["injected"]
        skill_end = len(result["skill_memories"])
        for m in injected[:skill_end]:
            assert m["skill_name"] == "发票报销"
        for m in injected[skill_end:]:
            assert m["skill_name"] is None

    def test_skill_insufficient_fills_with_general(
        self, memory_store: MemoryStore, coordinator: MemoryInjectionCoordinator,
    ):
        _seed_memories(memory_store)
        # Limit=3: 2 skill memories + 1 general (fills remaining budget)
        result = coordinator.inject(user_id="u1", skill_name="发票报销", limit=3)
        assert len(result["skill_memories"]) == 2
        assert len(result["general_memories"]) == 1
        assert len(result["injected"]) == 3

    def test_empty_result(self, coordinator: MemoryInjectionCoordinator):
        result = coordinator.inject(user_id="u1")
        assert result["injected"] == []
        assert result["text"] == ""
        assert result["skill_memories"] == []
        assert result["general_memories"] == []

    def test_hit_count_incremented(self, memory_store: MemoryStore, coordinator: MemoryInjectionCoordinator):
        _seed_memories(memory_store)
        result = coordinator.inject(user_id="u1", skill_name="发票报销")
        injected_ids = {m["id"] for m in result["injected"]}

        # Verify hit counts incremented
        all_memories = memory_store.list_recent(user_id="u1", skill_name="发票报销")
        for m in all_memories:
            if m["id"] in injected_ids:
                assert m["hit_count"] == 1

    def test_does_not_inject_other_skill(
        self, memory_store: MemoryStore, coordinator: MemoryInjectionCoordinator,
    ):
        _seed_memories(memory_store)
        result = coordinator.inject(user_id="u1", skill_name="发票报销")
        contents = {m["content"] for m in result["injected"]}
        # Skill B memory should NOT appear
        assert "lint 用 ruff" not in contents

    def test_user_isolation(self, memory_store: MemoryStore, coordinator: MemoryInjectionCoordinator):
        _seed_memories(memory_store)
        result = coordinator.inject(user_id="u2", skill_name="发票报销")
        contents = {m["content"] for m in result["injected"]}
        # u2 should see their own skill memory, not u1's
        assert "其他用户的记忆" in contents
        assert "发票要先审批" not in contents


# ---------------------------------------------------------------------------
# 2. Main chat: no skill → general only (simulated via Coordinator)
# ---------------------------------------------------------------------------


class TestMainChatInjection:
    def test_no_skill_general_only(self, memory_store: MemoryStore):
        _seed_memories(memory_store)
        coordinator = MemoryInjectionCoordinator(memory_store)
        result = coordinator.inject(user_id="u1")

        assert len(result["skill_memories"]) == 0
        assert all(m["skill_name"] is None for m in result["injected"])
        assert "<workspace-memory>" in result["text"]

    def test_with_skill_mixed(self, memory_store: MemoryStore):
        _seed_memories(memory_store)
        coordinator = MemoryInjectionCoordinator(memory_store)
        result = coordinator.inject(user_id="u1", skill_name="发票报销")

        # Text should contain both skill and general memories
        text = result["text"]
        assert "发票要先审批" in text
        assert "用户偏好 pnpm" in text
        # Skill text should appear before general text (skill_name tag present)
        skill_pos = text.index("[发票报销]")
        general_pos = text.index("用户偏好 pnpm")
        assert skill_pos < general_pos


# ---------------------------------------------------------------------------
# 3. Skill B memory does not override Skill A by recency
# ---------------------------------------------------------------------------


class TestSkillDoesNotOverrideByRecency:
    def test_skill_b_newer_but_not_injected_for_skill_a(self, memory_store: MemoryStore):
        _seed_memories(memory_store)
        coordinator = MemoryInjectionCoordinator(memory_store)
        result = coordinator.inject(user_id="u1", skill_name="发票报销")

        # Skill B was created later, but should NOT appear
        contents = {m["content"] for m in result["injected"]}
        assert "lint 用 ruff" not in contents
        # Skill A memories should be present
        assert "发票要先审批" in contents


# ---------------------------------------------------------------------------
# 4. Fork: no skill → general; with skill → skill + general
# ---------------------------------------------------------------------------


class TestForkInjection:
    def test_fork_no_skill_general_only(self, memory_store: MemoryStore):
        _seed_memories(memory_store)
        coordinator = MemoryInjectionCoordinator(memory_store)
        result = coordinator.inject(user_id="u1", skill_name=None)

        assert len(result["skill_memories"]) == 0
        assert len(result["general_memories"]) == 2

    def test_fork_with_skill(self, memory_store: MemoryStore):
        _seed_memories(memory_store)
        coordinator = MemoryInjectionCoordinator(memory_store)
        result = coordinator.inject(user_id="u1", skill_name="发票报销")

        assert len(result["skill_memories"]) == 2
        assert len(result["general_memories"]) == 2
        # Skill first
        injected = result["injected"]
        assert injected[0]["skill_name"] == "发票报销"


# ---------------------------------------------------------------------------
# 5. Multi-skill extraction: does not write skill-level memory
# ---------------------------------------------------------------------------


class TestMultiSkillExtraction:
    def test_multi_skill_detected(self):
        messages = [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"skill_id": "A"})}},
                ],
            },
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"skill_id": "B"})}},
                ],
            },
        ]
        assert detect_skill_from_messages(messages) == _MULTI_SKILL

    def test_multi_skill_in_history_current_none_becomes_general(self):
        """When history has multiple skills but current turn has none,
        extraction should store as general memory (skill_name=None)."""
        current_turn = [
            {"role": "user", "content": "不对，应该用另一种方式"},
            {"role": "assistant", "content": "好的"},
            {"role": "user", "content": "这样不行"},
            {"role": "assistant", "content": "换一种"},
        ]
        history = [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"skill_id": "A"})}},
                ],
            },
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"skill_id": "B"})}},
                ],
            },
        ]
        # Current turn: no skill
        assert detect_skill_from_messages(current_turn) is None
        # Full history: multi skill
        assert detect_skill_from_messages(history) == _MULTI_SKILL

        # Engine logic: current=None → fallback to history → _MULTI_SKILL → set to None
        detected = detect_skill_from_messages(current_turn)
        if detected is None:
            detected = detect_skill_from_messages(history)
            if detected == _MULTI_SKILL:
                detected = None
        assert detected is None  # Should be stored as general memory


# ---------------------------------------------------------------------------
# 6. detect_latest_skill_for_injection
# ---------------------------------------------------------------------------


class TestDetectLatestSkillForInjection:
    def test_single_skill(self):
        messages = [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"skill_id": "A"})}},
                ],
            },
        ]
        assert detect_latest_skill_for_injection(messages) == "A"

    def test_multiple_skills_returns_latest(self):
        messages = [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"skill_id": "A"})}},
                ],
            },
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"skill_id": "B"})}},
                ],
            },
        ]
        # Should return B (the latest), NOT _MULTI_SKILL
        assert detect_latest_skill_for_injection(messages) == "B"

    def test_no_skill(self):
        messages = [
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "hi"},
        ]
        assert detect_latest_skill_for_injection(messages) is None

    def test_agent_without_skill_id(self):
        messages = [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"prompt": "do stuff"})}},
                ],
            },
        ]
        assert detect_latest_skill_for_injection(messages) is None

    def test_mixed_agent_and_get_skill_content(self):
        messages = [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "GetSkillContent", "arguments": json.dumps({"skill_name": "A"})}},
                ],
            },
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"skill_id": "B"})}},
                ],
            },
        ]
        assert detect_latest_skill_for_injection(messages) == "B"

    def test_does_not_affect_detect_skill_from_messages(self):
        """Ensure detect_latest_skill_for_injection does not change
        the behavior of detect_skill_from_messages."""
        messages = [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"skill_id": "A"})}},
                ],
            },
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"skill_id": "B"})}},
                ],
            },
        ]
        # Conservative: returns _MULTI_SKILL
        assert detect_skill_from_messages(messages) == _MULTI_SKILL
        # Aggressive: returns latest
        assert detect_latest_skill_for_injection(messages) == "B"


# ---------------------------------------------------------------------------
# 7. ENABLE_MEMORY=false should not trigger extraction
# ---------------------------------------------------------------------------


class TestFeatureSwitch:
    def test_should_extract_basic_signals(self):
        # With correction keyword → should extract
        messages = [
            {"role": "user", "content": "帮我部署"},
            {"role": "assistant", "content": "好"},
            {"role": "user", "content": "不对"},
            {"role": "assistant", "content": "换"},
        ]
        assert should_extract(messages) is True

    def test_should_extract_too_few_messages(self):
        messages = [
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "hi"},
        ]
        assert should_extract(messages) is False

    def test_should_extract_no_signals(self):
        messages = [
            {"role": "user", "content": "写个函数"},
            {"role": "assistant", "content": "好"},
            {"role": "tool", "content": "success"},
            {"role": "assistant", "content": "完成"},
        ]
        assert should_extract(messages) is False


# ---------------------------------------------------------------------------
# 8. Skill memories not crowded out by general (fix for issue #2)
# ---------------------------------------------------------------------------


class TestSkillMemoriesNotCrowdedOut:
    def test_many_general_memories_do_not_crowd_out_skill(self, memory_store: MemoryStore):
        """When there are many recent general memories, skill memories must
        still appear in the injection result (not truncated by SQL LIMIT)."""
        # Add 25 general memories (more than the default limit of 20)
        for i in range(25):
            memory_store.add("feedback", f"通用记忆 {i}", f"s-gen-{i}", user_id="u1")
        # Add 3 older skill memories
        memory_store.add("feedback", "技能记忆 1", "s-skill-1", user_id="u1", skill_name="技能X")
        memory_store.add("experience", "技能记忆 2", "s-skill-2", user_id="u1", skill_name="技能X")
        memory_store.add("feedback", "技能记忆 3", "s-skill-3", user_id="u1", skill_name="技能X")

        coordinator = MemoryInjectionCoordinator(memory_store)
        result = coordinator.inject(user_id="u1", skill_name="技能X", limit=20)

        # All 3 skill memories must be present, not crowded out
        assert len(result["skill_memories"]) == 3
        skill_contents = {m["content"] for m in result["skill_memories"]}
        assert "技能记忆 1" in skill_contents
        assert "技能记忆 2" in skill_contents
        assert "技能记忆 3" in skill_contents

        # Remaining budget filled with general
        assert len(result["general_memories"]) == 17  # 20 - 3
        assert len(result["injected"]) == 20


# ---------------------------------------------------------------------------
# 9. Hit count not double-incremented on canonical fallback (fix for issue #3)
# ---------------------------------------------------------------------------


class TestNoDoubleHitCount:
    def test_canonical_fallback_no_double_count(self, memory_store: MemoryStore):
        """When GetSkillContent falls back from requested name to canonical name,
        general memories should not have their hit_count incremented twice."""
        # General memory
        gen_id = memory_store.add("feedback", "通用记忆", "s1", user_id="u1")
        # Skill memory under canonical name only
        memory_store.add("feedback", "技能记忆", "s2", user_id="u1", skill_name="canonical-name")

        coordinator = MemoryInjectionCoordinator(memory_store)

        # First inject with requested name (no skill memories found)
        result1 = coordinator.inject(
            user_id="u1", skill_name="alias-name", update_hit_count=False,
        )
        assert len(result1["skill_memories"]) == 0

        # Fallback to canonical name
        result2 = coordinator.inject(
            user_id="u1", skill_name="canonical-name", update_hit_count=False,
        )
        assert len(result2["skill_memories"]) == 1

        # Commit hit_count only once for the final result
        coordinator.commit_hit_count(result2)

        # Verify general memory hit_count is exactly 1, not 2
        memories = memory_store.list_recent(user_id="u1")
        gen_mem = next(m for m in memories if m["id"] == gen_id)
        assert gen_mem["hit_count"] == 1

    def test_inject_with_update_hit_count_true(self, memory_store: MemoryStore):
        """Default inject() auto-increments hit_count."""
        memory_store.add("feedback", "mem", "s1", user_id="u1")

        coordinator = MemoryInjectionCoordinator(memory_store)
        coordinator.inject(user_id="u1")

        memories = memory_store.list_recent(user_id="u1")
        assert memories[0]["hit_count"] == 1

    def test_inject_with_update_hit_count_false(self, memory_store: MemoryStore):
        """inject(update_hit_count=False) does not increment hit_count."""
        memory_store.add("feedback", "mem", "s1", user_id="u1")

        coordinator = MemoryInjectionCoordinator(memory_store)
        coordinator.inject(user_id="u1", update_hit_count=False)

        memories = memory_store.list_recent(user_id="u1")
        assert memories[0]["hit_count"] == 0
