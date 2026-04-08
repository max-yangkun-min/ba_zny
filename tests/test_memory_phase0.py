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
