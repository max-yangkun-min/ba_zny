"""Pause-state models for child fork agents."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from blade_agent.core.runtime.types import LLMRequestConfig


@dataclass(frozen=True, slots=True)
class ChildPauseState:
    session_id: str
    child_loop_name: str
    child_pause_tool_call_id: str
    parent_loop_name: str
    parent_tool_call_id: str
    description: str
    skill_id: str | None
    system_prompt: str
    tool_registry_token: str | None
    llm_config: LLMRequestConfig
    mode: str
    cwd: str
    max_turns_remaining: int
    parent_trace_context: dict[str, str] | None
    initial_user_prompt: str
    parent_llm_history_snapshot: list[dict[str, Any]]
    pause_tool: dict[str, Any]
    runtime_tool_names: frozenset[str] = frozenset()
    include_providers: frozenset[str] | None = None
    exclude_tools: frozenset[str] = frozenset()
