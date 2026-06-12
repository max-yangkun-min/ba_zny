"""Executing mode definition."""

from __future__ import annotations

from ._types import ModeId, ModeSpec, ToolFilter

EXECUTING_MODE = ModeSpec(
    id=ModeId.EXECUTING,
    title="执行模式",
    # 技能走 Blade CLI（blade skill use/run）；ReadSkill 仅供没有 Bash 的 planning 模式
    tool_filter=ToolFilter(exclude_names=frozenset({"skill:ReadSkill"})),
    pause_on_tools=frozenset({"builtin:AskUserQuestion"}),
)
