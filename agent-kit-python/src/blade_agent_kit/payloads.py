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


class TopicAssetRefPayload(TypedDict):
    topic_id: str
    path: str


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
    refs: NotRequired[list[PluginRefPayload]]
    topic_asset_refs: NotRequired[list[TopicAssetRefPayload]]


class CreateSessionPayload(TypedDict, total=False):
    chat_group_id: str
    runtime_type: Literal["sandbox", "daemon", "native"]
    intent: str
    solution_id: str
    solution_ref: dict[str, str]
    biz_role_id: str
    template_id: str
    primary_skill_id: str
    model: str
    enable_thinking: bool
    software_factory_id: int
    memory_enabled: bool
    env: dict[str, str]
    mcp_sources: list[McpSourcePayload]
    skip_confirmations: bool


class McpSourcePayload(TypedDict):
    id: str
    url: str
    bearer_token: NotRequired[str | None]
    exposure: NotRequired[Literal["lazy", "eager"]]
    include_tools: NotRequired[list[str] | None]
    eager_tools: NotRequired[list[str]]


class SessionSkillFilePayload(TypedDict):
    path: str
    content: str
    encoding: NotRequired[Literal["utf-8", "base64"]]
    executable: NotRequired[bool]


class SessionSkillUploadPayload(TypedDict):
    name: str
    files: list[SessionSkillFilePayload]
