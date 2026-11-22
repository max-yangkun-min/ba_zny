"""Executing mode definition."""

from __future__ import annotations

from ._types import ModeId, ModeSpec

EXECUTING_MODE = ModeSpec(
    id=ModeId.EXECUTING,
    title="执行模式",
    pause_on_tools=frozenset({"builtin:AskUserQuestion"}),
)
