"""Chat orchestration request/result types."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from blade_agent.core.protocols.tool_host import ToolApproval
from blade_agent.core.runtime.types import LLMRequestConfig, PathNamespace


@dataclass(frozen=True, slots=True)
class ChatRequest:
    session_id: str
    message: Any | None
    display_message: Any | None = None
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


@dataclass(frozen=True, slots=True)
class WorkspaceRuntimeContext:
    """One authoritative view of a Session workspace for chat execution."""

    host_path: Path
    tool_cwd: str
    lease_binding: str
    validate_host_path: bool
    runtime_home: str | None = None
    path_namespace: PathNamespace = "sandbox"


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
