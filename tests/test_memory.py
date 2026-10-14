"""Tests for the workspace-level learning memory system."""

import json


from blade_agent.host.memory import (
    format_for_injection,
    has_explicit_memory_request,
)
from blade_agent.host.memory.store import _parse_extraction_response


# ---------------------------------------------------------------------------
# MemoryStore
# ---------------------------------------------------------------------------






class TestMemoryRequestDetection:
    def test_detects_explicit_memory_request_for_immediate_review(self):
        messages = [
            {"role": "user", "content": "请记住：以后处理前端问题必须用浏览器验证。"},
            {"role": "assistant", "content": "好的"},
        ]
        assert has_explicit_memory_request(messages) is True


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
