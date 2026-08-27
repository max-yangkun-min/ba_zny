from __future__ import annotations

import asyncio
from datetime import date
from pathlib import Path

from blade_agent.host.orchestrator.prompt import (
    DEFAULT_BASE_PROMPT,
    DEFAULT_CHILD_AGENT_BASE_PROMPT,
    PromptBuilder,
)
from blade_agent.host.sessions.modes import ModeId, ModeSpec
from blade_agent.host.solutions import BizRole, Solution, SolutionRegistry, compile_template


def _agent_instructions(builder: PromptBuilder, result) -> str:
    assert result.assemble_context is not None
    assembly = asyncio.run(builder.assemble(result.assemble_context))
    item = next(
        item
        for item in assembly.contexts
        if item.name == "agent-instructions-solution"
    )
    return str(item.result.value.content)


def test_general_chat_uses_platform_default_prompt() -> None:
    solution = SolutionRegistry.scan_builtin().get("general_chat")
    builder = PromptBuilder()
    result = builder.build_prompt(
        mode=ModeSpec(id=ModeId.EXECUTING, title="执行", prompt="mode prompt"),
        solution=solution,
        biz_role_id="default",
        session_id="sess-1",
        base_prompt=DEFAULT_BASE_PROMPT,
        today=date(2026, 7, 15),
    )

    assert "## 行为约束" in result.system_prompt
    assert "Blade 平台能力统一通过 `blade` CLI 提供" in result.system_prompt
    assert "Node.js 项目默认使用 `pnpm`" in result.system_prompt
    assert "mode prompt" in result.system_prompt


def test_child_agent_prefers_pnpm() -> None:
    assert "Node.js 项目默认使用 `pnpm`" in DEFAULT_CHILD_AGENT_BASE_PROMPT
    assert "才尝试 `npm`" in DEFAULT_CHILD_AGENT_BASE_PROMPT


def test_solution_prompt_extends_platform_and_mode_prompt(tmp_path: Path) -> None:
    solution = Solution(
        manifest_id="default",
        name="Default",
        version="0.1.0",
        layout_type="default",
        source_dir=tmp_path,
        compiled_template=compile_template(
            "solution={{ solution.id }} session={{ session.id }} mode={{ mode.id }}",
            name="solution",
        ),
    )
    mode = ModeSpec(id=ModeId.EXECUTING, title="执行", prompt="mode prompt")

    builder = PromptBuilder()
    result = builder.build_prompt(
        mode=mode,
        solution=solution,
        session_id="sess-1",
        user_id="user@example.com",
        base_prompt="base prompt",
        memory="memory text",
        today=date(2026, 5, 6),
        cwd=str(tmp_path),
        user_workspace=tmp_path,
        compaction_enabled=True,
    )

    assert "base prompt" in result.system_prompt
    assert "mode prompt" in result.system_prompt
    assert "历史压缩归档" in result.system_prompt
    instructions = _agent_instructions(builder, result)
    assert "solution=default session=sess-1 mode=executing" in instructions
    # Solution 会话同样不把记忆放进 system prompt，它走 user message 的 system-reminder。
    assert "memory text" not in result.system_prompt
    assert result.user_message_injections == (
        "<system-reminder>\nmemory text\n</system-reminder>",
    )
    assert str(tmp_path) not in result.system_prompt
    assert "2026-05-06" not in result.system_prompt
    assert "solution=default" not in result.system_prompt
    assert '<instruction_file scope="solution-role"' in instructions


def test_multi_role_solution_without_role_uses_solution_prompt(tmp_path: Path) -> None:
    solution = Solution(
        manifest_id="product-dev",
        name="产品开发",
        version="0.1.0",
        layout_type="default",
        source_dir=tmp_path,
        compiled_template=compile_template("solution prompt", name="solution"),
        roles=(
            BizRole(
                id="frontend",
                name="前端开发",
                setup_dir=tmp_path / "roles" / "frontend",
                compiled_template=compile_template("frontend prompt", name="frontend"),
            ),
        ),
    )
    mode = ModeSpec(id=ModeId.EXECUTING, title="执行", prompt="mode prompt")

    builder = PromptBuilder()
    result = builder.build_prompt(
        mode=mode,
        solution=solution,
        base_prompt="base prompt",
        today=date(2026, 5, 6),
        cwd=str(tmp_path),
    )

    instructions = _agent_instructions(builder, result)
    assert "solution prompt" in instructions
    assert "frontend prompt" not in instructions
    assert "solution prompt" not in result.system_prompt
