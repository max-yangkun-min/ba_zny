"""Planning mode definition."""

from __future__ import annotations

from ._types import ModeId, ModeSpec, ToolFilter

PLANNING_MODE_PROMPT = (
    "规划模式已开启。用只读工具了解资料和工作区，必要时用 AskUserQuestion 向用户确认目标或约束。"
    "用户在对话里说开始执行时，仍保持规划模式。"
)

PLANNING_MODE = ModeSpec(
    id=ModeId.PLANNING,
    title="规划模式",
    prompt=PLANNING_MODE_PROMPT,
    tool_filter=ToolFilter(
        include_names=frozenset(
            {
                "builtin:AskUserQuestion",
                "file_ops:Read",
                "file_ops:Ls",
                "file_ops:Grep",
                "skill:ReadSkill",
            }
        )
    ),
    pause_on_tools=frozenset({"builtin:AskUserQuestion"}),
)
