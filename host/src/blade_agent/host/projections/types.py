"""Projection models shared by server, TUI, and web clients."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field


ContentBlockType = Literal[
    "text",
    "thinking",
    "tool_use",
    "tool_result",
    "tool_ui",
    "tool_bridge",
    "system_notification",
    "mode_change",
    "planning_enter",
    "planning_exit",
    "plan_status",
    "ask_user_answer",
]
TurnRole = Literal["user", "assistant", "system"]
TurnStatus = Literal["streaming", "completed", "paused", "failed", "interrupted"]


class ContentBlock(BaseModel):
    type: ContentBlockType
    content: Any = ""
    tool_call_id: str | None = None
    tool_name: str | None = None
    display_name: str | None = None


class ToolCallProjection(BaseModel):
    id: str
    tool_name: str
    display_name: str
    arguments: str = ""
    status: str = "pending"
    result: str | None = None
    duration_ms: int | None = None


class MemoryRef(BaseModel):
    id: int
    content_preview: str
    skill_name: str | None = None


class TurnProjection(BaseModel):
    id: str
    sequence: int
    turn_id: str
    loop_id: str
    role: TurnRole
    status: TurnStatus
    blocks: list[ContentBlock] = Field(default_factory=list)
    tool_calls: list[ToolCallProjection] = Field(default_factory=list)
    model: str | None = None
    usage: dict[str, Any] | None = None
    duration_ms: int = 0
    started_at: str | None = None
    context_window: int = 0
    memory_refs: list[MemoryRef] | None = None


class PatchEnvelope(BaseModel):
    sequence: int
    turn_id: str
    loop_id: str
    patch_type: str
    data: dict[str, Any] = Field(default_factory=dict)
