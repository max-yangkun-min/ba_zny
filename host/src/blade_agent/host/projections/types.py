"""Projection models shared by server, TUI, and web clients."""

from __future__ import annotations

from enum import StrEnum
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
    "plan_status",
    "ask_user_answer",
]
TurnRole = Literal["user", "assistant", "system"]
TurnStatus = Literal["streaming", "completed", "paused", "failed", "interrupted"]
CompactionTrigger = Literal["auto", "manual", "forced_retry"]
ToolCallStatus = Literal["pending", "done", "error", "cancelled", "awaiting_answer"]
ContextAction = Literal["published", "retained", "removed"]


class TurnKind(StrEnum):
    MESSAGE = "message"
    CONTEXT = "context"
    COMPACTION = "compaction"


class ContentBlock(BaseModel):
    type: ContentBlockType
    content: Any = ""
    tool_call_id: str | None = None
    delivery_id: str | None = None
    tool_name: str | None = None
    display_name: str | None = None


class PendingQuestionRef(BaseModel):
    child_loop_name: str
    child_tool_call_id: str
    description: str | None = None


class ToolCallProjection(BaseModel):
    id: str
    tool_name: str
    display_name: str
    arguments: str = ""
    status: ToolCallStatus = "pending"
    result: Any = None
    duration_ms: int | None = None
    ran_in_parallel: bool = False
    pending_question_ref: PendingQuestionRef | None = None


class MemoryRef(BaseModel):
    id: int
    content_preview: str
    skill_name: str | None = None


class FinalArtifact(BaseModel):
    kind: Literal["file", "link"]
    target: str
    label: str


class PostChatFollowup(BaseModel):
    assistant_entry_id: str
    recaption: str = ""
    suggestions: list[str] = Field(default_factory=list)
    final_artifacts: list[FinalArtifact] = Field(default_factory=list)
    feedback_eligible: bool = False
    feedback_scope: Literal["latest_result"] = "latest_result"


class TurnProjection(BaseModel):
    id: str
    sequence: int
    turn_id: str
    loop_id: str
    kind: TurnKind = TurnKind.MESSAGE
    role: TurnRole
    status: TurnStatus
    blocks: list[ContentBlock] = Field(default_factory=list)
    tool_calls: list[ToolCallProjection] = Field(default_factory=list)
    model: str | None = None
    usage: dict[str, Any] | None = None
    duration_ms: int = 0
    first_token_ms: int | None = None
    stream_duration_ms: int | None = None
    first_token_delivery_ms: float | None = None
    started_at: str | None = None
    context_window: int = 0
    memory_refs: list[MemoryRef] | None = None
    parent_fork_tool_call_id: str | None = None
    context_kind: str | None = None
    context_key: str | None = None
    context_name: str | None = None
    context_order: int | None = None
    context_action: ContextAction | None = None
    context_revision: str | None = None
    # 原始 Context 消息仅供开发者时间线诊断；常规消息投影不消费。
    context_content: Any = None
    display_title: str | None = None
    display_summary: str | None = None
    sources: list[Any] | None = None
    client_request_id: str | None = None
    compaction_id: str | None = None
    summary_preview: str | None = None
    summary_full: str | None = None
    archived_count: int | None = None
    archived_files: list[dict[str, Any]] | None = None
    archived_tool_calls: list[dict[str, Any]] | None = None
    tokens_before: int | None = None
    tokens_after: int | None = None
    saved_ratio: float | None = None
    trigger: CompactionTrigger | None = None
    failure_reason: str | None = None
    fallback_applied: bool | None = None
    post_chat_followup: PostChatFollowup | None = None


class PatchEnvelope(BaseModel):
    sequence: int
    turn_id: str
    loop_id: str
    patch_type: str
    data: dict[str, Any] = Field(default_factory=dict)
