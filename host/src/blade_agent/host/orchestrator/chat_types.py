"""Chat orchestration request/result types."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from blade_agent.core.protocols.tool_host import ToolApproval
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.host.knowledge_base import KnowledgeBaseSelection
from blade_agent.host.topic_assets import TopicAssetSelection
from blade_agent.host.workspace_context import WorkspaceRuntimeContext  # noqa: F401


@dataclass(frozen=True, slots=True)
class ChatRequest:
    session_id: str
    message: Any | None
    display_message: Any | None = None
    client_request_id: str | None = None
    model_override: str | None = None
    thinking_override: bool | None = None
    reasoning_level_override: str | None = None
    branch_tip: str | None = None
    registry_token: str | None = None
    tool_approval_override: ToolApproval | None = None
    headless: bool = False
    output_schema: dict[str, Any] | None = None
    submit_result_validator: Any | None = None
    compaction_ratio: float | None = None
    # Resolved by the host start/resume entry, never by callers guessing whether
    # context was already loaded. Continuations reuse the frozen run snapshot.
    start_reason: str = "user"
    # Server-rendered runtime notes that used to be prefixed onto the user
    # message. They become Context contributions instead.
    app_runtime_note: str | None = None
    kb_note: KnowledgeBaseSelection | None = None
    topic_asset_refs: list[dict[str, str]] | None = None
    topic_asset_note: TopicAssetSelection | None = None
    # 协同空间的房间现场（房间标识、成员名单、说话方式）。内置智能体被房间叫醒
    # 时由服务端注入，走 chat-room 这条 Context contribution。
    room_note: str | None = None


@dataclass(frozen=True, slots=True)
class ChatResult:
    output: str
    status: str
    duration_ms: int
    mode: str
    model: str | None = None
    turns_used: int = 0
    finish_reason: str = "completed"
    pause_tool: dict[str, Any] | None = None
    stable_prefix_length: int = 0
    system_prompt: str = ""
    interaction_messages: tuple[dict[str, Any], ...] = ()
    trace_context: dict[str, str] | None = None
    llm_config: LLMRequestConfig | None = None
    structured_result: dict[str, Any] | None = None
    workspace_cwd: str = ""
