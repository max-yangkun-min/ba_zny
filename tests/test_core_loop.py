"""Argument parsing behavior used by Python tool providers."""
from __future__ import annotations


from blade_agent.core.runtime.tool_arguments import _parse_arguments
from blade_agent.core.runtime.types import ToolResult


def test_parse_arguments_extracts_json_from_wrapped_text() -> None:
    assert _parse_arguments(
        '这里是参数：\n{"text":"hello","count":1}\n以上是完整 JSON。',
        tool_name="Echo",
    ) == {"text": "hello", "count": 1}


def test_parse_arguments_repairs_tail_truncated_json() -> None:
    assert _parse_arguments('{"text":"hello"', tool_name="Echo") == {"text": "hello"}


def test_parse_arguments_keeps_invalid_mid_json_as_error() -> None:
    result = _parse_arguments('{"text" "hello"}', tool_name="Echo")

    assert isinstance(result, ToolResult)
    assert result.is_error is True
    assert "Invalid arguments for tool 'Echo'" in result.output
