"""Data structures for host session modes."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum


class ModeId(StrEnum):
    PLANNING = "planning"
    EXECUTING = "executing"


@dataclass(frozen=True, slots=True)
class ToolFilter:
    include_names: frozenset[str] | None = None
    exclude_names: frozenset[str] = frozenset()


@dataclass(frozen=True, slots=True)
class ModeSpec:
    id: ModeId
    title: str
    prompt: str = ""
    tool_filter: ToolFilter = field(default_factory=ToolFilter)
    model_override: str | None = None
    pause_on_tools: frozenset[str] = frozenset()
    max_turns: int = 300
