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
    dynamic_tool_entries: tuple[Any, ...] = ()
    include_providers: frozenset[str] | None = None
    exclude_tools: frozenset[str] = frozenset()


def build_child_pause_entry(
    *,
    parent_loop_name: str,
    parent_tool_call_id: str,
    child_loop_name: str,
    description: str,
    pause_tool_data: dict[str, Any],
) -> dict[str, Any]:
    pause_payload = dict(pause_tool_data)
    source_loop = {
        "name": child_loop_name,
        "description": description,
    }
    pause_payload["source_loop"] = source_loop
    return {
        "kind": "child_pause",
        "loop_name": parent_loop_name,
        "data": {
            "child_loop_name": child_loop_name,
            "child_pause_tool_call_id": str(pause_payload.get("tool_call_id") or ""),
            "parent_fork_tool_call_id": parent_tool_call_id,
            "source_loop": source_loop,
            "pause_tool_data": pause_payload,
        },
    }
