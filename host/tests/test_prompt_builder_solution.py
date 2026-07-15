from __future__ import annotations

from datetime import date
from pathlib import Path

from blade_agent.host.orchestrator.prompt import DEFAULT_BASE_PROMPT, PromptBuilder
from blade_agent.host.sessions.modes import ModeId, ModeSpec
from blade_agent.host.solutions import BizRole, Solution, SolutionRegistry, compile_template


def test_general_chat_uses_platform_default_prompt() -> None:
    solution = SolutionRegistry.scan_builtin().get("general_chat")
    identity = "你是一个智能助手，能够理解用户意图并使用工具完成任务。"
    result = PromptBuilder().build_prompt(
        mode=ModeSpec(id=ModeId.EXECUTING, title="执行", prompt="mode prompt"),
        solution=solution,
        biz_role_id="default",
        session_id="sess-1",
        base_prompt=DEFAULT_BASE_PROMPT,
        today=date(2026, 7, 15),
    )

    assert result.system_prompt.count(identity) == 1
    assert "## 行为约束" in result.system_prompt
    assert "mode prompt" in result.system_prompt


def test_solution_prompt_extends_platform_and_mode_prompt(tmp_path: Path) -> None:
    solution = Solution(
        id="default",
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
        id="product-dev",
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
