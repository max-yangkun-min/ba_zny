from __future__ import annotations

from datetime import date
from pathlib import Path
from types import SimpleNamespace

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.orchestrator import PromptBuilder
from blade_agent.host.sessions import MODES, TEMPLATES, ModeId, TemplateId


def test_prompt_builder_builds_prompt_in_fixed_order() -> None:
    builder = PromptBuilder()

    skill = SimpleNamespace(
        skill_id="skill-a",
        description="本地技能",
        md_path=Path("/tmp/skill-a/SKILL.md"),
    )
    remote_skill = SimpleNamespace(
        skill_id="remote-skill",
        description="远程技能",
        md_path=Path("/tmp/remote-skill/SKILL.md"),
    )
    result = builder.build_prompt(
        template=TEMPLATES[TemplateId.SKILL_EDITOR],
        mode=MODES[ModeId.PLANNING],
        base_prompt="base",
        tools=[
            ToolSpec(
                name="builtin:AskUserQuestion",
                display_name="提问",
                description="向用户提问",
                parameters={},
            )
        ],
        skills=[skill],
        memory="memory",
        today=date(2026, 4, 8),
        auto_search_skills=[remote_skill],
    )

    expected_system_parts = [
        "base",
        TEMPLATES[TemplateId.SKILL_EDITOR].prompt.strip(),
        MODES[ModeId.PLANNING].prompt.strip(),
        PromptBuilder.build_tool_guidance([
            ToolSpec(
                name="builtin:AskUserQuestion",
                display_name="提问",
                description="向用户提问",
                parameters={},
            )
        ]),
        PromptBuilder.build_skills_prompt([skill]),
        "memory",
        PromptBuilder.build_runtime_context(network_online=False),
        PromptBuilder.build_date_reminder(date(2026, 4, 8)),
    ]
    assert result.system_prompt == "\n\n".join(expected_system_parts)
    assert result.user_message_injections == (PromptBuilder.build_auto_search_prompt([remote_skill]),)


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
                name="file_ops:Write",
                display_name="写入文件",
                description="写入文件内容",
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
    assert "`mcp__github_search_issues`" in guidance
    assert "file_ops:Read" not in guidance
    assert "builtin:AskUserQuestion" not in guidance
    assert "优先使用 `Read`" in guidance
    assert "PDF、Word、Excel" in guidance
    assert "严禁用 `Write`" in guidance
    assert ".docx" in guidance
    assert "仅支持写入纯文本格式" in guidance


def test_prompt_builder_tool_guidance_recommends_render_html() -> None:
    guidance = PromptBuilder.build_tool_guidance(
        [
            ToolSpec(
                name="builtin:RenderHtml",
                display_name="渲染 HTML",
                description="渲染一段业务界面或报告卡片 HTML",
                parameters={},
            )
        ]
    )

    assert "`RenderHtml`" in guidance
    assert "看板、报告卡片" in guidance
    assert "优先调用 `RenderHtml`" in guidance
    assert "避免技术术语、emoji" in guidance


def test_planning_mode_constraint_references_read_file() -> None:
    constraint = MODES[ModeId.PLANNING].prompt

    assert "Read" in constraint
    assert "SearchSkills" in constraint
    assert "GetSkillContent" in constraint
    assert "AskUserQuestion" in constraint
    assert "ExitPlanMode" in constraint


def test_skill_editor_guidance_mentions_session_tools() -> None:
    guidance = TEMPLATES[TemplateId.SKILL_EDITOR].prompt

    assert "ListSessions" in guidance
    assert "GetSessionHistory" in guidance


def test_build_cwd_info_without_sandbox_uses_host_path() -> None:
    info = PromptBuilder.build_cwd_info("/host/workspace/s1")

    assert "当前工作目录: /host/workspace/s1" in info
    assert "路径参数优先使用相对路径" in info
    assert "每次 Bash 调用在独立 shell 中执行" in info
    assert "请通过 Bash 的 `cwd` 参数传入绝对路径" in info
    assert "pwd" not in info
    assert "Docker 沙盒" not in info


def test_build_cwd_info_with_sandbox_uses_container_path() -> None:
    info = PromptBuilder.build_cwd_info("/workspace", sandbox_enabled=True)

    assert "当前工作目录: /workspace" in info
    assert "`pwd` 会返回 `/workspace`" in info
    assert "路径参数优先使用相对路径" in info
    assert "每次 Bash 调用在独立 shell 中执行" in info
    assert "请通过 Bash 的 `cwd` 参数传入绝对路径" in info
    assert "Docker 沙盒" in info
