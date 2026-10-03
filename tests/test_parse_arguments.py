from __future__ import annotations

from blade_agent.core.runtime import tool_arguments as loop_module
from blade_agent.core.runtime.types import ToolResult


def test_parse_arguments_parses_json_object() -> None:
    assert loop_module._parse_arguments('{"city":"上海","limit":3}', tool_name="Search") == {
        "city": "上海",
        "limit": 3,
    }


def test_parse_arguments_extracts_json_from_markdown_code_block() -> None:
    raw_arguments = """
    参数如下：

    ```json
    {"city":"上海","status":"open"}
    ```
    """

    assert loop_module._parse_arguments(raw_arguments, tool_name="Search") == {
        "city": "上海",
        "status": "open",
    }


def test_parse_arguments_repairs_truncated_json_near_tail() -> None:
    raw_arguments = '{"city":"上海","filters":{"status":"open"}'

    assert loop_module._parse_arguments(raw_arguments, tool_name="Search") == {
        "city": "上海",
        "filters": {"status": "open"},
    }


def test_parse_arguments_does_not_repair_non_tail_error(
    monkeypatch,
) -> None:
    attempted = False

    def fake_repair(text: str) -> str | None:
        nonlocal attempted
        attempted = True
        return text

    monkeypatch.setattr(loop_module, "_try_repair_truncated_json", fake_repair)

    result = loop_module._parse_arguments(
        '{"city": nope, "status":"open"}',
        tool_name="Search",
    )

    assert attempted is False
    assert isinstance(result, ToolResult)
    assert result.is_error is True
