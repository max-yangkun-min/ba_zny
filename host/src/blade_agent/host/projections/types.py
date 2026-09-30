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


class RunTiming(BaseModel):
    """一次运行（用户轮或子智能体）的实际墙钟区间。"""

    run_id: str
    scope: Literal["chat", "subagent"]
    loop_id: str
    started_at: str | None = None
    duration_ms: int | None = None
    status: Literal["completed", "failed", "cancelled", "paused", "incomplete"] = (
        "completed"
    )


class ToolCallProjection(BaseModel):
    id: str
    tool_name: str
    display_name: str
    arguments: str = ""
    status: ToolCallStatus = "pending"
    result: Any = None
    duration_ms: int | None = None
    # 工具真正进入执行的墙钟起点。排队/待审批的调用没有该值（#2581 A2）。
    started_at: str | None = None
    ran_in_parallel: bool = False
    # 该工具派生的子智能体运行区间，仅作外层展示，不参与模型/工具样本累加。
    subagent_runs: list[RunTiming] = Field(default_factory=list)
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
    error_message: str | None = None
    blocks: list[ContentBlock] = Field(default_factory=list)
    tool_calls: list[ToolCallProjection] = Field(default_factory=list)
    model: str | None = None
    usage: dict[str, Any] | None = None
    # 模型请求区间：provider 请求起止，不含后续工具。None 表示未知，不用 0 冒充。
    duration_ms: int | None = None
    first_token_ms: int | None = None
    stream_duration_ms: int | None = None
    first_token_delivery_ms: float | None = None
    # 模型请求墙钟起点；进行中的轮次只有该值，没有跨度。
    started_at: str | None = None
    # `started_at` 是否来自生产者上报（而非旧会话的落盘回落）。瀑布只承认前者。
    has_reported_timing: bool = False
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
    topic_asset_refs: list[dict[str, str]] | None = None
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
