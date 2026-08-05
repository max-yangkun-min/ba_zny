from __future__ import annotations

from datetime import date
from pathlib import Path

from blade_agent.host.orchestrator.prompt import (
    DEFAULT_BASE_PROMPT,
    DEFAULT_CHILD_AGENT_BASE_PROMPT,
    PromptBuilder,
)
from blade_agent.host.sessions.modes import ModeId, ModeSpec
from blade_agent.host.solutions import BizRole, Solution, SolutionRegistry, compile_template


def test_general_chat_uses_platform_default_prompt() -> None:
    solution = SolutionRegistry.scan_builtin().get("general_chat")
    result = PromptBuilder().build_prompt(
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


def test_platform_prompt_honors_role_or_skill_declared_parallelism() -> None:
    assert "Role 或 Skill 声明的必要并行优先" in DEFAULT_BASE_PROMPT
    assert "就属于“必要”场景" in DEFAULT_BASE_PROMPT
    assert "按其中的适用条件和工作流执行" in DEFAULT_BASE_PROMPT
    assert "软件工厂完整应用开发" not in DEFAULT_BASE_PROMPT
    assert "紧接着必须读取 `agent_board`" not in DEFAULT_BASE_PROMPT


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

    result = PromptBuilder().build_prompt(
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
    assert "solution=default session=sess-1 mode=executing" in result.system_prompt
    assert "memory text" in result.system_prompt
    assert str(tmp_path) in result.system_prompt
    assert "2026-05-06" in result.system_prompt
    assert result.system_prompt.index("base prompt") < result.system_prompt.index(
        "solution=default"
    )
    assert result.system_prompt.index("solution=default") < result.system_prompt.index(
        "mode prompt"
    )

    assert '<agents-md source="solution" solution="default">' in result.system_prompt
    assert "优先级不得高于系统提示词、模式提示词、工具规则或用户消息" in result.system_prompt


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

    result = PromptBuilder().build_prompt(
        mode=mode,
        solution=solution,
        base_prompt="base prompt",
        today=date(2026, 5, 6),
        cwd=str(tmp_path),
    )

    assert "solution prompt" in result.system_prompt
    assert "frontend prompt" not in result.system_prompt
