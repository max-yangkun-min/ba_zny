"""Socket.IO event schema registry for backend-driven SDK type generation."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from blade_agent.host.projections import PatchEnvelope, TurnProjection


class _AllowExtraModel(BaseModel):
    model_config = ConfigDict(extra="allow")


class WhatIfPayload(_AllowExtraModel):
    from_step: int | str | None = None
    quotes: list[Any] | None = None
    deprecate_entry_ids: list[str] | None = None


class ChatSend(BaseModel):
    session_id: str = Field(min_length=1)
    message: Any
    mode: Literal["planning", "executing"] | None = None
    askuser_answer: dict[str, Any] | None = None
    model: str | None = None
    thinking_override: bool | None = None
    headless: bool = False
    output_schema: dict[str, Any] | None = None
    whatif: WhatIfPayload | None = None
    replay_decision: str | None = None
    runtime_env: dict[str, str] | None = None
    compaction_ratio: float | None = Field(None, ge=0, lt=1)


class ChatAppend(BaseModel):
    session_id: str = Field(min_length=1)
    message: str = Field(min_length=1)


class ChatStop(BaseModel):
    session_id: str = Field(min_length=1)


class ChatCompact(BaseModel):
    session_id: str = Field(min_length=1)


class SessionSubscribe(BaseModel):
    session_id: str = Field(min_length=1)
    mode: str = "full"


class SessionSubscribeBatch(BaseModel):
    sessions: list[SessionSubscribe] = Field(min_length=1, max_length=200)


class SessionUnsubscribe(BaseModel):
    session_id: str = Field(min_length=1)


class AgentBoardProjectSubscribe(BaseModel):
    project_id: int


class AgentBoardProjectUnsubscribe(BaseModel):
    project_id: int


class AgentBoardBoardTaskChanged(_AllowExtraModel):
    project_id: int
    action: Literal["created", "updated", "deleted"]
    task: dict[str, Any]


class AgentBoardFileOp(_AllowExtraModel):
    project_id: int
    session_id: str
    tool_call_id: str | None = None
    action: str
    file_path: str
    description: str | None = None
    content_preview: str | None = None
    final_content: str | None = None
    content_delta: bool | None = None
    is_final: bool | None = None
    created_at: str


class ChatEnd(_AllowExtraModel):
    session_id: str | None = None
    status: str | None = None
    result: Any | None = None
    finish_reason: str | None = None
    chat_run_id: str | None = None


class ChatStart(_AllowExtraModel):
    session_id: str | None = None


class SessionUpdated(_AllowExtraModel):
    session_id: str
    model: str | None = None
    replay_state: dict[str, Any] | None = None
    intent: str | None = None


class WorkspaceFilesChanged(_AllowExtraModel):
    session_id: str
    file_path: str | None = None


class SystemError(_AllowExtraModel):
    message: str
    session_id: str | None = None
    code: str | int | None = None
    detail: Any = None


class SystemNotification(_AllowExtraModel):
    session_id: str | None = None
    notification_type: str
    title: str
    detail: str | None = None
    status: str | None = None
    metadata: dict[str, Any] | None = None


class TurnProjectionPayload(TurnProjection):
    session_id: str
    solution_id: str | None = None
    template_id: str | None = None


class PatchEnvelopePayload(PatchEnvelope):
    session_id: str


class ChatCompactAck(_AllowExtraModel):
    status: str
    message: str | None = None
    code: str | int | None = None


class ChatStopAck(_AllowExtraModel):
    status: str
    message: str | None = None
    code: str | int | None = None


class AsrReady(_AllowExtraModel):
    request_id: str
    provider: str


class AsrText(_AllowExtraModel):
    text: str
    request_id: str | None = None


class AsrError(_AllowExtraModel):
    message: str
    request_id: str | None = None


class AsrClosed(_AllowExtraModel):
    request_id: str


class VibeLogsLine(_AllowExtraModel):
    session_id: str
    line: str


class VibeLogsEnd(_AllowExtraModel):
    session_id: str


class FactoryProjectCreated(_AllowExtraModel):
    project_name: str
    gitea_repo: str = ""
    source_session_id: str
    client_request_id: str = ""


CLIENT_TO_SERVER: dict[str, type[BaseModel] | None] = {
    "chat:send": ChatSend,
    "chat:stop": ChatStop,
    "chat:append": ChatAppend,
    "chat:compact": ChatCompact,
    "session:subscribe": SessionSubscribe,
    "session:subscribe_batch": SessionSubscribeBatch,
    "session:unsubscribe": SessionUnsubscribe,
    "agent-board:project:subscribe": AgentBoardProjectSubscribe,
    "agent-board:project:unsubscribe": AgentBoardProjectUnsubscribe,
    "asr:start": None,
    "asr:audio": None,
    "asr:stop": None,
    "vibe:logs:start": None,
    "vibe:logs:stop": None,
    "gis.event.analysis.request": None,
}


SERVER_TO_CLIENT: dict[str, type[BaseModel] | None] = {
    "chat:start": ChatStart,
    "chat:end": ChatEnd,
    "chat:append:ack": None,
    "session:updated": SessionUpdated,
    "workspace:files_changed": WorkspaceFilesChanged,
    "system:error": SystemError,
    "system:notification": SystemNotification,
    "turn:start": TurnProjectionPayload,
    "turn:patch": PatchEnvelopePayload,
    "turn:end": TurnProjectionPayload,
    "task:updated": None,
    "task:synced": None,
    "artifact:created": None,
    "artifact:updated": None,
    "bg:started": None,
    "bg:tasks_completed": None,
    "skills:changed": None,
    "session:rewind": None,
    "asr:ready": AsrReady,
    "asr:partial": AsrText,
    "asr:final": AsrText,
    "asr:closed": AsrClosed,
    "asr:error": AsrError,
    "vibe:logs:line": VibeLogsLine,
    "vibe:logs:end": VibeLogsEnd,
    "replay:input_mismatch": None,
    "agent-board:board-task:changed": AgentBoardBoardTaskChanged,
    "agent-board:file-op": AgentBoardFileOp,
}


ACK_EVENTS: dict[str, type[BaseModel] | None] = {
    "chat:stop": ChatStopAck,
    "chat:compact": ChatCompactAck,
    "gis.event.analysis.request": None,
}


__all__ = [
    "ACK_EVENTS",
    "CLIENT_TO_SERVER",
    "SERVER_TO_CLIENT",
    "ChatCompact",
    "ChatCompactAck",
    "ChatStopAck",
    "ChatEnd",
    "ChatSend",
    "ChatStart",
    "ChatStop",
    "AsrClosed",
    "AsrError",
    "AsrReady",
    "AsrText",
    "PatchEnvelopePayload",
    "SessionSubscribe",
    "SessionSubscribeBatch",
    "SessionUnsubscribe",
    "SessionUpdated",
    "SystemError",
    "SystemNotification",
    "TurnProjectionPayload",
    "VibeLogsEnd",
    "VibeLogsLine",
    "WhatIfPayload",
    "WorkspaceFilesChanged",
    "FactoryProjectCreated",
]
