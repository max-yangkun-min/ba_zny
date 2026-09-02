"""Chat orchestration request/result types."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from blade_agent.core.protocols.tool_host import ToolApproval
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.host.knowledge_base import KnowledgePresearch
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
    # 用户 @ 了知识库时服务端预检索的结果；本轮会被注入成一次真实的 kb_search
    # 工具调用记录（见 `orchestrator/kb_presearch.py`）。续跑（AskUser 作答）不
    # 重发消息、也不重新预检索，这里就是 None，因此不会重复注入。
    kb_presearch: KnowledgePresearch | None = None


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
    user_message_injections: tuple[str, ...] = ()
    interaction_messages: tuple[dict[str, Any], ...] = ()
    trace_context: dict[str, str] | None = None
    llm_config: LLMRequestConfig | None = None
    structured_result: dict[str, Any] | None = None
