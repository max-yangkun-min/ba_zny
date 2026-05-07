"""Tests for the workspace-level learning memory system."""

import json
import sqlite3
import threading

import pytest

from blade_agent.host.memory import (
    _MULTI_SKILL,
    MemoryStore,
    detect_skill_from_messages,
    format_for_injection,
    should_extract,
)
from blade_agent.host.memory.store import _parse_extraction_response


# ---------------------------------------------------------------------------
# MemoryStore
# ---------------------------------------------------------------------------


@pytest.fixture
def memory_store():
    """Create an in-memory MemoryStore for testing."""
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA journal_mode=WAL")
    lock = threading.Lock()
    return MemoryStore(conn, lock)


class TestMemoryStore:
    def test_add_and_list(self, memory_store: MemoryStore):
        memory_store.add("feedback", "用户偏好使用 pnpm", "session-1", user_id="user-a")
        memory_store.add("experience", "docker build 需要先 cd 到目录", "session-2", user_id="user-a")

        memories = memory_store.list_recent(user_id="user-a")
        assert len(memories) == 2
        # Most recent first
        assert memories[0]["content"] == "docker build 需要先 cd 到目录"
        assert memories[1]["content"] == "用户偏好使用 pnpm"

    def test_list_filters_by_user_id(self, memory_store: MemoryStore):
        memory_store.add("feedback", "memory for user-a", "s1", user_id="user-a")
        memory_store.add("feedback", "memory for user-b", "s2", user_id="user-b")
        memory_store.add("feedback", "global memory", "s3", user_id=None)

        # user-a sees own + global
        memories_a = memory_store.list_recent(user_id="user-a")
        contents = {m["content"] for m in memories_a}
        assert "memory for user-a" in contents
        assert "global memory" in contents
        assert "memory for user-b" not in contents

        # No user_id sees only global (NULL user_id) memories
        null_memories = memory_store.list_recent()
        assert len(null_memories) == 1
        assert null_memories[0]["content"] == "global memory"

    def test_list_recent_limit(self, memory_store: MemoryStore):
        for i in range(10):
            memory_store.add("feedback", f"memory {i}", "s1")

        memories = memory_store.list_recent(limit=3)
        assert len(memories) == 3
        # Should be the 3 most recent
        assert memories[0]["content"] == "memory 9"

    def test_increment_hit_count(self, memory_store: MemoryStore):
        id1 = memory_store.add("feedback", "mem1", "s1")
        id2 = memory_store.add("experience", "mem2", "s1")

        memory_store.increment_hit_count([id1, id2])
        memory_store.increment_hit_count([id1])

        memories = memory_store.list_recent()
        hit_counts = {m["id"]: m["hit_count"] for m in memories}
        assert hit_counts[id1] == 2
        assert hit_counts[id2] == 1

    def test_increment_empty_ids(self, memory_store: MemoryStore):
        # Should not raise
        memory_store.increment_hit_count([])

    def test_count(self, memory_store: MemoryStore):
        assert memory_store.count() == 0
        memory_store.add("feedback", "mem", "s1")
        assert memory_store.count() == 1


# ---------------------------------------------------------------------------
# should_extract
# ---------------------------------------------------------------------------


class TestShouldExtract:
    def test_too_few_messages(self):
        messages = [
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "hi"},
        ]
        assert should_extract(messages) is False

    def test_tool_error_triggers(self):
        messages = [
            {"role": "user", "content": "run the build"},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "function": {
                            "name": "Bash",
                            "arguments": '{"command":"build","description":"运行构建"}',
                        }
                    }
                ],
            },
            {"role": "tool", "content": '{"error": "command not found"}'},
            {"role": "assistant", "content": "let me try another way"},
            {"role": "tool", "content": '{"result": "success"}'},
        ]
        assert should_extract(messages) is True

    def test_user_correction_triggers(self):
        messages = [
            {"role": "user", "content": "帮我部署"},
            {"role": "assistant", "content": "我来用 npm install"},
            {"role": "user", "content": "不对，应该是用 pnpm"},
            {"role": "assistant", "content": "好的，使用 pnpm"},
        ]
        assert should_extract(messages) is True

    def test_user_memory_request_triggers(self):
        messages = [
            {"role": "user", "content": "帮我看一下项目"},
            {"role": "assistant", "content": "好的"},
            {"role": "user", "content": "你帮我记下，我喜欢用 bun + ts，而不是 curl"},
            {"role": "assistant", "content": "已了解"},
        ]
        assert should_extract(messages) is True

    def test_no_signal_skips(self):
        messages = [
            {"role": "user", "content": "帮我写一个函数"},
            {"role": "assistant", "content": "好的"},
            {"role": "tool", "content": '{"result": "done"}'},
            {"role": "assistant", "content": "完成了"},
        ]
        assert should_extract(messages) is False

    def test_correction_keyword_不要(self):
        messages = [
            {"role": "user", "content": "查询数据"},
            {"role": "assistant", "content": "结果"},
            {"role": "user", "content": "不要用这个方法"},
            {"role": "assistant", "content": "换一种"},
        ]
        assert should_extract(messages) is True

    def test_historical_signal_does_not_retrigger_on_clean_interaction(self):
        all_messages = [
            {"role": "user", "content": "帮我部署"},
            {"role": "assistant", "content": "用 npm"},
            {"role": "user", "content": "不对，改成 pnpm"},
            {"role": "assistant", "content": "好的，改成 pnpm"},
            {"role": "user", "content": "顺便看看日志"},
            {"role": "assistant", "content": "日志已经整理好了"},
        ]
        interaction_messages = all_messages[-2:]
        assert should_extract(all_messages, interaction_messages) is False


# ---------------------------------------------------------------------------
# format_for_injection
# ---------------------------------------------------------------------------


class TestFormatForInjection:
    def test_mixed_types(self):
        memories = [
            {"type": "feedback", "content": "用户偏好 pnpm", "skill_name": None},
            {"type": "experience", "content": "docker build 需要先 cd", "skill_name": None},
        ]
        result = format_for_injection(memories)
        assert "<workspace-memory>" in result
        assert "## 用户反馈" in result
        assert "## 试错经验" in result
        assert "用户偏好 pnpm" in result
        assert "docker build 需要先 cd" in result

    def test_skill_tag_in_output(self):
        memories = [
            {"type": "feedback", "content": "用 bc 算", "skill_name": "记忆测试"},
            {"type": "feedback", "content": "通用偏好", "skill_name": None},
        ]
        result = format_for_injection(memories)
        assert "[记忆测试] 用 bc 算" in result
        assert "- 通用偏好" in result

    def test_feedback_only(self):
        memories = [{"type": "feedback", "content": "test", "skill_name": None}]
        result = format_for_injection(memories)
        assert "## 用户反馈" in result
        assert "## 试错经验" not in result

    def test_empty_memories(self):
        assert format_for_injection([]) == ""


# ---------------------------------------------------------------------------
# _parse_extraction_response
# ---------------------------------------------------------------------------


class TestParseExtractionResponse:
    def test_valid_json_array(self):
        raw = '[{"type": "feedback", "content": "用户偏好 pnpm"}]'
        result = _parse_extraction_response(raw)
        assert len(result) == 1
        assert result[0]["type"] == "feedback"

    def test_json_in_code_fence(self):
        raw = '```json\n[{"type": "experience", "content": "先 cd 再 build"}]\n```'
        result = _parse_extraction_response(raw)
        assert len(result) == 1
        assert result[0]["type"] == "experience"

    def test_json_with_surrounding_text(self):
        raw = 'Here are the results:\n[{"type": "feedback", "content": "test"}]\nDone.'
        result = _parse_extraction_response(raw)
        assert len(result) == 1

    def test_empty_array(self):
        assert _parse_extraction_response("[]") == []

    def test_invalid_json(self):
        assert _parse_extraction_response("not json at all") == []

    def test_invalid_type_filtered(self):
        raw = '[{"type": "invalid", "content": "test"}, {"type": "feedback", "content": "ok"}]'
        result = _parse_extraction_response(raw)
        assert len(result) == 1
        assert result[0]["type"] == "feedback"

    def test_cap_at_5(self):
        items = [{"type": "feedback", "content": f"item {i}"} for i in range(10)]
        raw = json.dumps(items)
        result = _parse_extraction_response(raw)
        assert len(result) == 5

    def test_empty_content_filtered(self):
        raw = '[{"type": "feedback", "content": "  "}, {"type": "feedback", "content": "valid"}]'
        result = _parse_extraction_response(raw)
        assert len(result) == 1
        assert result[0]["content"] == "valid"


# ---------------------------------------------------------------------------
# Skill-level isolation
# ---------------------------------------------------------------------------


class TestSkillIsolation:
    def test_add_with_skill_name(self, memory_store: MemoryStore):
        id1 = memory_store.add("feedback", "发票需要先审批", "s1", skill_name="发票报销")
        memories = memory_store.list_recent(skill_name="发票报销")
        assert len(memories) == 1
        assert memories[0]["id"] == id1
        assert memories[0]["skill_name"] == "发票报销"

    def test_list_recent_filters_by_skill_name(self, memory_store: MemoryStore):
        memory_store.add("feedback", "发票需要先审批", "s1", skill_name="发票报销")
        memory_store.add("experience", "lint 要用 ruff", "s2", skill_name="代码检查")
        memory_store.add("feedback", "用户偏好 pnpm", "s3", skill_name=None)

        # No skill_name: only general (NULL) memories
        general = memory_store.list_recent()
        assert len(general) == 1
        assert general[0]["content"] == "用户偏好 pnpm"

        # skill_name="发票报销": 发票报销 + general, NOT 代码检查
        invoice = memory_store.list_recent(skill_name="发票报销")
        contents = {m["content"] for m in invoice}
        assert "发票需要先审批" in contents
        assert "用户偏好 pnpm" in contents
        assert "lint 要用 ruff" not in contents

    def test_skill_and_user_combined_filter(self, memory_store: MemoryStore):
        memory_store.add("feedback", "a-skill", "s1", user_id="u1", skill_name="技能A")
        memory_store.add("feedback", "b-skill", "s2", user_id="u2", skill_name="技能A")
        memory_store.add("feedback", "general", "s3", user_id=None, skill_name=None)

        # user u1 + skill 技能A: own skill memory + general
        result = memory_store.list_recent(user_id="u1", skill_name="技能A")
        contents = {m["content"] for m in result}
        assert "a-skill" in contents
        assert "general" in contents
        assert "b-skill" not in contents


# ---------------------------------------------------------------------------
# detect_skill_from_messages
# ---------------------------------------------------------------------------


class TestDetectSkillFromMessages:
    def test_single_skill(self):
        messages = [
            {"role": "user", "content": "帮我报销"},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "function": {
                            "name": "Agent",
                            "arguments": json.dumps({"skill_id": "发票报销", "prompt": "..."}),
                        }
                    }
                ],
            },
            {"role": "tool", "content": "done"},
        ]
        assert detect_skill_from_messages(messages) == "发票报销"

    def test_no_agent_calls(self):
        messages = [
            {"role": "user", "content": "帮我写代码"},
            {"role": "assistant", "content": "好的"},
        ]
        assert detect_skill_from_messages(messages) is None

    def test_multiple_different_skills(self):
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

    def test_same_skill_twice(self):
        messages = [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"skill_id": "X"})}},
                ],
            },
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"skill_id": "X"})}},
                ],
            },
        ]
        assert detect_skill_from_messages(messages) == "X"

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
        assert detect_skill_from_messages(messages) is None

    def test_get_skill_content_detected(self):
        messages = [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "GetSkillContent", "arguments": json.dumps({"skill_name": "记名字"})}},
                ],
            },
        ]
        assert detect_skill_from_messages(messages) == "记名字"

    def test_mixed_agent_and_get_skill_content_same_skill(self):
        messages = [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "GetSkillContent", "arguments": json.dumps({"skill_name": "X"})}},
                ],
            },
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "Agent", "arguments": json.dumps({"skill_id": "X"})}},
                ],
            },
        ]
        assert detect_skill_from_messages(messages) == "X"

    def test_mixed_different_skills(self):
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
        assert detect_skill_from_messages(messages) == _MULTI_SKILL
