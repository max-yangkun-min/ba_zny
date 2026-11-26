"""Socket.IO event schema registry for backend-driven SDK type generation."""

from __future__ import annotations

import json
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class _AllowExtraModel(BaseModel):
    model_config = ConfigDict(extra="allow")


class WhatIfPayload(_AllowExtraModel):
    from_step: int | str | None = None
    quotes: list[Any] | None = None
    deprecate_entry_ids: list[str] | None = None


class PluginRef(BaseModel):
    provider: Literal["plugin"]
    plugin: str = Field(min_length=1, max_length=64)
    server: str = Field(min_length=1, max_length=128)
    id: str = Field(min_length=1, max_length=2048)
    label: str = Field(min_length=1, max_length=512)


class SkillRef(BaseModel):
    provider: Literal["skill"]
    id: str = Field(min_length=1, max_length=2048)
    label: str = Field(min_length=1, max_length=512)


class TopicAssetRef(BaseModel):
    topic_id: str = Field(min_length=1, max_length=128)
    path: str = Field(min_length=1, max_length=2048)


class ContextAttachmentFile(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=512)
    session_id: str | None = Field(None, min_length=1, max_length=128)
    path: str | None = Field(None, min_length=1, max_length=2048)

    @model_validator(mode="after")
    def file_path(self) -> "ContextAttachmentFile":
        if (self.session_id is None) != (self.path is None):
            raise ValueError("资料文件需要同时提供会话和路径")
        if self.path is None:
            return self
        if "\\" in self.path or ":" in self.path or any(part in ("", ".", "..") for part in self.path.removeprefix("/").split("/")):
            raise ValueError("资料文件必须使用有效的会话文件路径")
        return self


class ContextAttachment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=128)
    label: str = Field(min_length=1, max_length=512)
    content: str = Field(max_length=64000)
    action: Literal["remove", "restore"] | None = None
    update_format: Literal["snapshot", "diff"] | None = None
    data: dict[str, Any] | None = None
    files: list[ContextAttachmentFile] = Field(default_factory=list, max_length=20)

    @model_validator(mode="after")
    def context_operation(self) -> "ContextAttachment":
        if self.action == "remove":
            if self.content or self.data is not None or self.files or self.update_format is not None:
                raise ValueError("撤销资料不能同时提供正文、数据、文件或更新格式")
        elif not self.content:
            raise ValueError("资料正文不能为空")
        if self.action == "restore" and self.update_format is None:
            raise ValueError("恢复会话资料需要提供完整快照的更新格式")
        return self


class MessageContext(BaseModel):
    context_attachments: list[ContextAttachment] = Field(default_factory=list, max_length=20)

    @model_validator(mode="after")
    def attachment_budget(self) -> "MessageContext":
        attachments = self.context_attachments
        if not attachments:
            return self
        if len({item.id for item in attachments}) != len(attachments):
            raise ValueError("同一消息的资料 ID 不能重复")
        if len(json.dumps([item.model_dump(exclude_none=True, exclude_defaults=True) for item in attachments], ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")) > 256 * 1024:
            raise ValueError("消息附加资料不能超过 256 KiB")
        return self


InputKind = Literal["user", "external_event", "system"]


class ContextSource(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: str = Field(min_length=9, max_length=136, pattern=r"^session:")
    arguments: dict[str, Any] = Field(default_factory=dict)


class SendOptions(MessageContext):
    """Complete options for the single durable input protocol."""
    model_config = ConfigDict(extra="forbid")
    context_sources: list[ContextSource] = Field(default_factory=list, max_length=20)
    askuser_answer: dict[str, Any] | None = None
    mode: Literal["planning", "executing"] | None = None
    model: str | None = None
    thinking_override: bool | None = None
    reasoning_level: Literal["off", "minimal", "low", "medium", "high", "xhigh", "max"] | None = None
    headless: bool = False
    output_schema: dict[str, Any] | None = None
    whatif: WhatIfPayload | None = None
    replay_decision: Literal["keep_replay", "continue_replay"] | None = None
    refs: list[PluginRef | SkillRef] = Field(default_factory=list, max_length=20)
    topic_asset_refs: list[TopicAssetRef] = Field(default_factory=list, max_length=20)
    queue_when_running: bool = False
    queue_priority: int | None = Field(default=None, ge=-100, le=100)
    release_native_wait: bool | None = None
    batch_key: str | None = Field(default=None, max_length=128)
    input_kind: InputKind | None = None
    received_at: str | None = Field(default=None, min_length=1, max_length=64)
    time_zone: str | None = Field(default=None, min_length=1, max_length=64)


class ChatSend(SendOptions):
    """Deprecated legacy chat:send payload. New clients use AgentSession.send / chat:append."""
    # Keep the legacy request/response shape for existing 1.0.x clients.
    model_config = ConfigDict(extra="ignore")
    session_id: str = Field(min_length=1)
    message: Any
    client_request_id: str | None = Field(None, max_length=128)
    mode: str | None = None
    replay_decision: str | None = None
    runtime_env: dict[str, str] | None = None
    app_context: dict[str, Any] | None = None
    compaction_ratio: float | None = Field(None, ge=0, lt=1)


class ChatAppend(BaseModel):
    session_id: str = Field(min_length=1)
    message: Any
    client_request_id: str = Field(min_length=1, max_length=128)
    options: SendOptions = Field(default_factory=SendOptions)
    app_context: dict[str, Any] | None = None
    replay_resolution: Literal["keep_replay", "continue_replay"] | None = None


class ChatQueueRequest(BaseModel):
    session_id: str = Field(min_length=1)
    client_request_id: str = Field(min_length=1, max_length=128)


class ChatDeliveryAck(BaseModel):
    status: Literal["accepted", "not_found", "error"]
    request_id: str | None = None
    item_id: str | None = None
    queue_status: str | None = None
    execution_id: str | None = None
    message: str | None = None


class ChatStop(BaseModel):
    session_id: str = Field(min_length=1)
    chat_run_id: str | None = Field(default=None, min_length=1)


class ChatCompact(BaseModel):
    session_id: str = Field(min_length=1)


class ChatModel(BaseModel):
    session_id: str = Field(min_length=1)
    model: str = Field(min_length=1)


class SessionSubscribe(BaseModel):
    session_id: str = Field(min_length=1)
    mode: Literal["full", "status"] = "full"
    event_format: Literal["raw", "log"] = "raw"
    after_sequence: int = Field(default=0, ge=0)
    after_log_seq: int | None = Field(default=None, ge=0)
    resume: bool = False


class InternalSessionSubscribe(SessionSubscribe):
    # 第一方 Web 的精简模式传输优化，不进入 SDK 生成协议。
    internal_stream_tokens: bool = True


class SessionSubscribeBatch(BaseModel):
    sessions: list[SessionSubscribe] = Field(min_length=1, max_length=200)


class InternalSessionSubscribeBatch(BaseModel):
    sessions: list[InternalSessionSubscribe] = Field(min_length=1, max_length=200)


class SessionUnsubscribe(BaseModel):
    session_id: str = Field(min_length=1)


class AgentBoardProjectSubscribe(BaseModel):
    project_id: int


class AgentBoardProjectUnsubscribe(BaseModel):
    project_id: int


class ChatRoomSubscribe(BaseModel):
    room_id: str = Field(min_length=1, max_length=64)


class ChatRoomUnsubscribe(BaseModel):
    room_id: str = Field(min_length=1, max_length=64)


class BoardTaskSnapshot(_AllowExtraModel):
    status: Literal["todo", "running", "ended", "archive"]


class AgentBoardBoardTaskChanged(_AllowExtraModel):
    project_id: int
    action: Literal["created", "updated", "deleted"]
    task: BoardTaskSnapshot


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
    cancelled_client_request_ids: list[str] | None = None
    result: Any | None = None
    finish_reason: str | None = None
    chat_run_id: str | None = None


class ChatQueueList(BaseModel):
    session_id: str = Field(min_length=1)


class ChatQueueUpdate(BaseModel):
    session_id: str = Field(min_length=1)
    item_id: str = Field(min_length=1)
    expected_version: int = Field(ge=1)
    message: str = Field(min_length=1)


class ChatQueueReorder(BaseModel):
    session_id: str = Field(min_length=1)
    expected_revision: int = Field(ge=0)
    ordered_ids: list[str]


class ChatQueueCancel(BaseModel):
    session_id: str = Field(min_length=1)
    item_id: str = Field(min_length=1)
    expected_version: int | None = Field(default=None, ge=1)


class ChatQueueDeliver(BaseModel):
    session_id: str = Field(min_length=1)
    item_id: str = Field(min_length=1)
    expected_version: int = Field(ge=1)


class ChatQueueResume(BaseModel):
    session_id: str = Field(min_length=1)


class ChatQueueItem(_AllowExtraModel):
    id: str
    content: str
    position: int
    version: int
    status: str
    created_at: str
    updated_at: str
    target_run_id: str | None = None
    error: str | None = None


class ChatQueueSnapshot(_AllowExtraModel):
    """权威队列快照。``revision`` 单调递增，客户端据此丢弃过期快照。"""

    session_id: str
    revision: int
    paused: bool = False
    pause_reason: str | None = None
    items: list[ChatQueueItem] = Field(default_factory=list)


class ChatQueueAck(ChatQueueSnapshot):
    status: str = "ok"
    message: str | None = None
    delivery: ChatDeliveryAck | None = None


class ChatQueueUpdated(ChatQueueSnapshot):
    pass


class ChatStart(_AllowExtraModel):
    session_id: str | None = None
    chat_run_id: str | None = None


class SessionUpdated(_AllowExtraModel):
    workspace_path: str | None = None
    chat_group_id: str | None = None
    session_id: str
    model: str | None = None
    replay_state: dict[str, Any] | None = None
    intent: str | None = None
    project_id: int | None = None
    project_name: str | None = None


class CreatedSessionSnapshot(_AllowExtraModel):
    parent_session_id: str | None = None
    subagent_name: str | None = None
    subagent_readonly: bool | None = None


class SessionCreated(_AllowExtraModel):
    session_id: str
    # Same object as a GET /api/sessions list item; absent when it could not be read.
    session: CreatedSessionSnapshot | None = None


class WorkspaceFilesChanged(_AllowExtraModel):
    session_id: str
    file_path: str | None = None
    # Paths changed since the previous workspace poll, relative to the
    # workspace; directories end with "/". Absent when unknown or too many.
    file_paths: list[str] | None = None


class MCPAppChanged(_AllowExtraModel):
    session_id: str
    source_id: str


class SystemError(_AllowExtraModel):
    message: str
    chat_run_id: str | None = None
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


class RawWireEvent(_AllowExtraModel):
    type: str
    payload: dict[str, Any]
    stream_sequence: int | None = None
    log_seq: int | None = None
    step_log_seq: int | None = None
    delta_seq: int | None = None


class TurnEvents(BaseModel):
    server_time: str | None = None
    session_id: str
    events: list[RawWireEvent]


class TurnTiming(BaseModel):
    session_id: str
    loop_name: str
    turn_id: str
    first_token_delivery_ms: float = Field(ge=0)


class ChatCompactAck(_AllowExtraModel):
    status: str
    run_id: str | None = None
    message: str | None = None
    code: str | int | None = None


class ChatModelAck(_AllowExtraModel):
    status: str
    model: str | None = None
    message: str | None = None


class ChatSendAck(_AllowExtraModel):
    status: str
    chat_run_id: str | None = None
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


class FactoryProjectCreated(_AllowExtraModel):
    project_name: str
    source_session_id: str
    client_request_id: str = ""


CLIENT_TO_SERVER: dict[str, type[BaseModel] | None] = {
    "chat:send": ChatSend,
    "chat:stop": ChatStop,
    "chat:append": ChatAppend,
    "chat:queue:request": ChatQueueRequest,
    "chat:compact": ChatCompact,
    "chat:model": ChatModel,
    "chat:queue:list": ChatQueueList,
    "chat:queue:update": ChatQueueUpdate,
    "chat:queue:reorder": ChatQueueReorder,
    "chat:queue:cancel": ChatQueueCancel,
    "chat:queue:deliver": ChatQueueDeliver,
    "chat:queue:resume": ChatQueueResume,
    "session:subscribe": SessionSubscribe,
    "session:subscribe_batch": SessionSubscribeBatch,
    "session:unsubscribe": SessionUnsubscribe,
    "agent-board:project:subscribe": AgentBoardProjectSubscribe,
    "agent-board:project:unsubscribe": AgentBoardProjectUnsubscribe,
    "asr:start": None,
    "asr:audio": None,
    "asr:stop": None,
    "gis.event.analysis.request": None,
}


class ProfileChanged(BaseModel):
    version: str | None = None
    scope: Literal["unit"] | None = None
    unit_change_origin: str | None = None


class PackRecordsChanged(BaseModel):
    pack: str
    collection: str


class BrowserLoginRejected(BaseModel):
    user_id: str


SERVER_TO_CLIENT: dict[str, type[BaseModel] | None] = {
    "auth:login_rejected": BrowserLoginRejected,
    "chat:start": ChatStart,
    "chat:end": ChatEnd,
    "chat:queue:updated": ChatQueueUpdated,
    "session:created": SessionCreated,
    "session:updated": SessionUpdated,
    "workspace:files_changed": WorkspaceFilesChanged,
    "mcp-app:changed": MCPAppChanged,
    "profile:changed": ProfileChanged,
    "pack:records_changed": PackRecordsChanged,
    "system:error": SystemError,
    "system:notification": SystemNotification,
    "turn:events": TurnEvents,
    "turn:timing": TurnTiming,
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
    "replay:input_mismatch": None,
    "agent-board:board-task:changed": AgentBoardBoardTaskChanged,
    "agent-board:file-op": AgentBoardFileOp,
}


ACK_EVENTS: dict[str, type[BaseModel] | None] = {
    "chat:send": ChatSendAck,
    "chat:stop": ChatStopAck,
    "chat:compact": ChatCompactAck,
    "chat:model": ChatModelAck,
    "chat:append": ChatQueueAck,
    "chat:queue:request": ChatDeliveryAck,
    "chat:queue:list": ChatQueueAck,
    "chat:queue:update": ChatQueueAck,
    "chat:queue:reorder": ChatQueueAck,
    "chat:queue:cancel": ChatQueueAck,
    "chat:queue:deliver": ChatQueueAck,
    "chat:queue:resume": ChatQueueAck,
    "gis.event.analysis.request": None,
}


__all__ = [
    "ACK_EVENTS",
    "CLIENT_TO_SERVER",
    "SERVER_TO_CLIENT",
    "ChatCompact",
    "ChatCompactAck",
    "ChatSendAck",
    "ChatStopAck",
    "ChatEnd",
    "ChatSend",
    "ChatStart",
    "ChatStop",
    "ChatQueueAck",
    "ChatQueueCancel",
    "ChatQueueDeliver",
    "ChatQueueItem",
    "ChatQueueList",
    "ChatQueueReorder",
    "ChatQueueResume",
    "ChatQueueSnapshot",
    "ChatQueueUpdate",
    "ChatQueueUpdated",
    "AsrClosed",
    "AsrError",
    "AsrReady",
    "AsrText",
    "SessionSubscribe",
    "SessionSubscribeBatch",
    "SessionUnsubscribe",
    "SessionCreated",
    "SessionUpdated",
    "SystemError",
    "SystemNotification",
    "WhatIfPayload",
    "WorkspaceFilesChanged",
    "FactoryProjectCreated",
    "InternalSessionSubscribe",
    "InternalSessionSubscribeBatch",
]
