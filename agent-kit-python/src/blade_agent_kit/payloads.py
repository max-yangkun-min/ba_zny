"""Typed request payloads for Blade Agent server APIs."""

from __future__ import annotations

from typing import Any, Literal, NotRequired, TypedDict


class WhatIfPayload(TypedDict, total=False):
    from_step: int
    quotes: list[dict[str, Any]]
    deprecate_entry_ids: list[str]


class AskUserAnswerPayload(TypedDict, total=False):
    prompt_id: str
    answer: str


class PluginRefPayload(TypedDict):
    provider: Literal["plugin"]
    plugin: str
    server: str
    id: str
    label: str


class SkillRefPayload(TypedDict):
    provider: Literal["skill"]
    id: str
    label: str


class TopicAssetRefPayload(TypedDict):
    topic_id: str
    path: str


class ContextAttachmentPayload(TypedDict):
    """Remove with action="remove"/empty content; restore with action="restore" and a snapshot."""
    id: str
    label: str
    content: str
    action: NotRequired[Literal["remove", "restore"]]
    update_format: NotRequired[Literal["snapshot", "diff"]]
    data: NotRequired[dict[str, Any] | None]
    files: NotRequired[list[dict[str, str]]]


class ChatSendPayload(TypedDict):
    session_id: str
    message: str | list[dict[str, Any]]
    mode: NotRequired[Literal["planning", "executing"]]
    model: NotRequired[str]
    thinking_override: NotRequired[bool]
    headless: NotRequired[bool]
    output_schema: NotRequired[dict[str, Any] | None]
    askuser_answer: NotRequired[AskUserAnswerPayload]
    whatif: NotRequired[WhatIfPayload]
    replay_decision: NotRequired[Literal["keep_replay", "continue_replay"]]
    runtime_env: NotRequired[dict[str, str]]
    app_context: NotRequired[dict[str, Any]]
    context_attachments: NotRequired[list[ContextAttachmentPayload]]
    refs: NotRequired[list[PluginRefPayload | SkillRefPayload]]
    topic_asset_refs: NotRequired[list[TopicAssetRefPayload]]
    input_kind: NotRequired[Literal["user", "external_event", "system"]]
    received_at: NotRequired[str]
    time_zone: NotRequired[str]


class CreateSessionPayload(TypedDict, total=False):
    initiator: Literal["ui", "sdk"]
    anonymous: bool
    chat_group_id: str
    intent: str
    solution_id: str
    solution_ref: dict[str, str]
    biz_role_id: str
    model: str
    enable_thinking: bool
    software_factory_id: int
    memory_enabled: bool
    env: dict[str, str]
    mcp_sources: list[McpSourcePayload]
    skip_confirmations: bool


class McpSourcePayload(TypedDict):
    description: NotRequired[str]
    id: str
    url: str
    bearer_token: NotRequired[str | None]
    exposure: NotRequired[Literal["lazy", "eager"]]
    include_tools: NotRequired[list[str] | None]
    eager_tools: NotRequired[list[str]]


class UpdateSessionConfigurationPayload(TypedDict):
    version: str
    expected_revision: NotRequired[int]
    solution_ref: NotRequired[dict[str, str]]
    solution_id: NotRequired[str]
    session_solution_asset_id: NotRequired[str]
    biz_role_id: NotRequired[str]
    model: NotRequired[str]
    enable_thinking: NotRequired[bool | None]
    memory_enabled: NotRequired[bool]
    env: NotRequired[dict[str, str]]
    disable_tools: NotRequired[list[str]]
    mcp_sources: NotRequired[list[McpSourcePayload]]
    skip_confirmations: NotRequired[bool]
    compaction_ratio: NotRequired[float | None]


class SessionSkillFilePayload(TypedDict):
    path: str
    content: str
    encoding: NotRequired[Literal["utf-8", "base64"]]
    executable: NotRequired[bool]


class SessionSkillUploadPayload(TypedDict):
    name: str
    files: list[SessionSkillFilePayload]


class ActionPlacePayload(TypedDict):
    connector: str
    connection: str
    conversation: str
    app: NotRequired[str]
    thread: NotRequired[str]
    message: NotRequired[str]
    sender: NotRequired[str]
    conversation_type: NotRequired[Literal["p2p", "group", "unknown"]]
    conversation_name: NotRequired[str]
    sender_name: NotRequired[str]


class ActionOriginPayload(TypedDict):
    """Backend-only input attestation; sandbox credentials cannot register it."""
    id: str
    kind: Literal["owner", "external"]
    material: NotRequired[str]
    places: NotRequired[list[ActionPlacePayload]]


class InputOriginBindingPayload(TypedDict):
    session_id: str
    request_id: str
    origin_ids: list[str]
    origins: NotRequired[list[ActionOriginPayload]]


class ApprovalDecisionPayload(TypedDict):
    """Owner backend only. Arguments and recipients cannot be replaced here."""
    expected_revision: int
    payload_digest: str
    decision_request_id: str
    approve: bool


class ApprovalCancelExecutionPayload(TypedDict):
    session: str
    execution: str
