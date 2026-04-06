from __future__ import annotations

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.orchestrator import PromptBuilder


def test_prompt_builder_sorts_layers_and_splits_transient_content() -> None:
    builder = PromptBuilder()

    result = builder.compose(
        [
            builder.layer("auto_search", "auto-search"),
            builder.layer("skills", "skill-list"),
            builder.layer("base_prompt", "base"),
            builder.layer("memory", "   "),
            builder.layer("tool_guidance", "tool-guide"),
            builder.layer("date_reminder", "date-reminder"),
            builder.layer("mode_constraint", "mode-constraint"),
        ]
    )

    assert [layer.name for layer in result.layers] == [
        "base_prompt",
        "tool_guidance",
        "skills",
        "mode_constraint",
        "date_reminder",
        "auto_search",
    ]
    assert result.system_prompt == "base\n\ntool-guide\n\nskill-list"
    assert result.user_message_injections == (
        "mode-constraint",
        "date-reminder",
        "auto-search",
    )
    assert result.stable_prefix_length == len("base\n\ntool-guide")


def test_prompt_builder_tool_guidance_uses_llm_visible_tool_names() -> None:
    guidance = PromptBuilder.build_tool_guidance(
        [
            ToolSpec(
                name="file_ops:Read",
                display_name="读取文件",
                description="读取工作区文件内容",
                parameters={},
            ),
            ToolSpec(
                name="builtin:AskUserQuestion",
                display_name="向用户提问",
                description="向用户提出问题",
                parameters={},
            ),
            ToolSpec(
                name="mcp:github:search_issues",
                display_name="搜索 Issue",
                description="搜索 GitHub Issue",
                parameters={},
            ),
        ]
    )

    assert "`Read`" in guidance
    assert "`AskUserQuestion`" in guidance
    assert "`mcp:github:search_issues`" in guidance
    assert "file_ops:Read" not in guidance
    assert "builtin:AskUserQuestion" not in guidance


def test_planning_mode_constraint_references_read_file() -> None:
    constraint = PromptBuilder.build_mode_constraint("planning")

    assert "使用 Read " in constraint


def test_skill_editor_guidance_extract_from_history_mentions_session_tools() -> None:
    guidance = PromptBuilder().build_skill_editor_guidance(
        "skill_editor:extract_from_history"
    )

    assert "ListSessions" in guidance
    assert "GetSessionHistory" in guidance
