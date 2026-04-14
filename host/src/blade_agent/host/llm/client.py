"""Stateless OpenAI-compatible LLM client."""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import Any

import httpx
from openai import AsyncOpenAI
from openai.types import CompletionUsage
from openai.types.chat import ChatCompletionMessage
from openai.types.chat.chat_completion_chunk import (
    ChoiceDeltaToolCall,
    ChoiceDeltaToolCallFunction,
)

from blade_agent.core.protocols.llm import LLMClient as LLMClientProtocol
from blade_agent.core.runtime.types import LLMRequestConfig

from .compat import OpenAICompat, resolve_compat
from .config import LLMProfile, get_ssl_verify

logger = logging.getLogger(__name__)


def _extract_reasoning(delta: Any, compat: OpenAICompat) -> str | None:
    for field in compat.reasoning_fields:
        if text := getattr(delta, field, None):
            return str(text)
    extra = getattr(delta, "model_extra", None) or {}
    for field in compat.reasoning_fields:
        if text := extra.get(field):
            return str(text)
    return None


def _extract_reasoning_details(
    delta: Any, compat: OpenAICompat
) -> list[dict[str, Any]]:
    for field in compat.reasoning_details_fields:
        details = getattr(delta, field, None)
        if isinstance(details, list):
            return [item for item in details if isinstance(item, dict)]
    extra = getattr(delta, "model_extra", None) or {}
    for field in compat.reasoning_details_fields:
        details = extra.get(field)
        if isinstance(details, list):
            return [item for item in details if isinstance(item, dict)]
    return []


def _strip_images(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for message in messages:
        content = message.get("content")
        if not isinstance(content, list):
            result.append(message)
            continue
        filtered = [
            part
            for part in content
            if not isinstance(part, dict)
            or part.get("type") not in {"image_url", "image"}
        ]
        if not filtered:
            result.append(
                {
                    **message,
                    "content": "[image removed: model does not support vision]",
                }
            )
        elif len(filtered) != len(content):
            result.append({**message, "content": filtered})
        else:
            result.append(message)
    return result


def _prepare_messages_for_request(
    messages: list[dict[str, Any]],
    compat: OpenAICompat,
) -> list[dict[str, Any]]:
    prepared = [dict(message) for message in messages]
    if not compat.supports_image_input:
        prepared = _strip_images(prepared)

    result: list[dict[str, Any]] = []
    for message in prepared:
        converted = dict(message)
        if message.get("role") == "assistant" and compat.requires_reasoning_replay:
            reasoning = message.get("_reasoning") or message.get("reasoning")
            reasoning_details = message.get("_reasoning_details") or message.get(
                "reasoning_details"
            )
            if compat.replay_reasoning_mode == "keep":
                if reasoning:
                    converted["reasoning"] = reasoning
                if reasoning_details:
                    converted["reasoning_details"] = reasoning_details
            elif compat.replay_reasoning_mode == "textify" and reasoning:
                content = converted.get("content", "")
                thinking_text = f"<thinking>\n{reasoning}\n</thinking>"
                converted["content"] = (
                    f"{thinking_text}\n\n{content}" if content else thinking_text
                )
            elif compat.replay_reasoning_mode == "drop":
                converted.pop("reasoning", None)
                converted.pop("reasoning_details", None)

        converted.pop("_usage", None)
        converted.pop("_finish_reason", None)
        converted.pop("_reasoning", None)
        converted.pop("_reasoning_details", None)
        converted.pop("_blocks", None)
        converted.pop("_duration_ms", None)
        if converted.get("content") is None:
            converted["content"] = ""
        if converted.get("role") == "tool" and not isinstance(
            converted.get("content"), str
        ):
            converted["content"] = str(converted.get("content", ""))
        result.append(converted)
    return result


def _build_request_kwargs(
    profile: LLMProfile,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
    compat: OpenAICompat,
) -> tuple[dict[str, Any], dict[str, Any]]:
    kwargs: dict[str, Any] = {
        "model": profile.model,
        "messages": messages,
        "stream": True,
    }
    if compat.supports_stream_usage:
        kwargs["stream_options"] = {"include_usage": True}
    if tools:
        kwargs["tools"] = tools

    extra_body, thinking_kwargs = compat.build_thinking_params(profile.enable_thinking)
    kwargs.update(thinking_kwargs)
    if profile.provider_order and "openrouter.ai" in profile.api_base.lower():
        extra_body["provider"] = {"order": profile.provider_order}
    request_options = {"extra_body": extra_body} if extra_body else {}
    return kwargs, request_options


class OpenAICompatLLMClient(LLMClientProtocol):
    """Stateless implementation of the core LLM protocol."""

    def __init__(self, profile: LLMProfile) -> None:
        self._profile = profile

    @property
    def default_model(self) -> str:
        return self._profile.model

    def _resolve_profile(self, config: LLMRequestConfig | None) -> LLMProfile:
        profile = self._profile.with_request(config)
        if not profile.backend:
            profile = LLMProfile(
                model=profile.model,
                api_base=profile.api_base,
                api_key=profile.api_key,
                extra_headers=dict(profile.extra_headers),
                drop_params=profile.drop_params,
                provider_order=list(profile.provider_order),
                enable_thinking=profile.enable_thinking,
                backend="",
                context_window=profile.context_window,
                supports_vision=profile.supports_vision,
            )
        return profile

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        profile = self._resolve_profile(config)
        compat = resolve_compat(
            profile.model,
            profile.api_base,
            profile.backend,
            supports_vision_override=profile.supports_vision,
        )
        return _prepare_messages_for_request(messages, compat)

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: LLMRequestConfig | None = None,
        on_delta: Callable[[Any], None] | None = None,
        on_reasoning_delta: Callable[[str], None] | None = None,
        on_tool_call_created: Callable[[Any], None] | None = None,
    ) -> dict[str, Any]:
        profile = self._resolve_profile(config)
        compat = resolve_compat(
            profile.model,
            profile.api_base,
            profile.backend,
            supports_vision_override=profile.supports_vision,
        )
        prepared_messages = _prepare_messages_for_request(messages, compat)
        kwargs, request_options = _build_request_kwargs(
            profile,
            prepared_messages,
            tools,
            compat,
        )

        content_parts: list[str] = []
        reasoning_parts: list[str] = []
        reasoning_details_parts: list[dict[str, Any]] = []
        tool_calls_acc: dict[int, dict[str, str]] = {}
        usage: CompletionUsage | None = None
        finish_reason: str | None = None

        async with httpx.AsyncClient(
            verify=get_ssl_verify(),
            timeout=httpx.Timeout(300, connect=10),
        ) as http_client:
            client = AsyncOpenAI(
                api_key=profile.api_key or "EMPTY",
                base_url=profile.api_base or None,
                default_headers=profile.extra_headers or None,
                http_client=http_client,
            )
            stream = await client.chat.completions.create(
                **kwargs,
                extra_body=request_options.get("extra_body"),
            )
            async for chunk in stream:
                chunk_usage = getattr(chunk, "usage", None)
                if chunk_usage:
                    usage = chunk_usage

                if not chunk.choices:
                    continue

                choice = chunk.choices[0]
                delta = choice.delta
                if choice.finish_reason:
                    finish_reason = choice.finish_reason

                reasoning_text = _extract_reasoning(delta, compat)
                if reasoning_text:
                    reasoning_parts.append(reasoning_text)
                    if on_reasoning_delta:
                        on_reasoning_delta(reasoning_text)

                reasoning_details = _extract_reasoning_details(delta, compat)
                if reasoning_details:
                    reasoning_details_parts.extend(reasoning_details)

                if delta.content:
                    content_parts.append(delta.content)
                    if on_delta:
                        on_delta(delta)

                if delta.tool_calls:
                    for tool_call_delta in delta.tool_calls:
                        index = tool_call_delta.index
                        if index not in tool_calls_acc:
                            tool_calls_acc[index] = {
                                "id": "",
                                "name": "",
                                "arguments": "",
                            }
                        acc = tool_calls_acc[index]
                        if tool_call_delta.id:
                            acc["id"] = tool_call_delta.id
                        if tool_call_delta.function:
                            if tool_call_delta.function.name:
                                acc["name"] = tool_call_delta.function.name
                                if on_tool_call_created:
                                    on_tool_call_created(
                                        ChoiceDeltaToolCall(
                                            index=index,
                                            id=acc["id"],
                                            type="function",
                                            function=ChoiceDeltaToolCallFunction(
                                                name=acc["name"],
                                                arguments="",
                                            ),
                                        )
                                    )
                            if tool_call_delta.function.arguments:
                                acc["arguments"] += tool_call_delta.function.arguments

        if finish_reason is None:
            logger.warning(
                "LLM stream ended without finish_reason. model=%s content_len=%d tool_calls=%d",
                profile.model,
                sum(len(part) for part in content_parts),
                len(tool_calls_acc),
            )
            raise RuntimeError(
                f"模型 {profile.model} 流式响应未正常结束（未收到 finish_reason），"
                "可能是服务端断流或网关超时，请重试。"
            )

        full_content = "".join(content_parts)
        if not full_content and not tool_calls_acc:
            logger.warning(
                "LLM returned empty content and no tool_calls. model=%s",
                profile.model,
            )
            for msg in prepared_messages[-2:]:
                logger.warning(
                    "  recent message: role=%s content=%s",
                    msg.get("role"),
                    (str(msg.get("content", ""))[:200] or "(empty)"),
                )
            raise RuntimeError(
                f"模型 {profile.model} 返回了空响应（无文本内容也无工具调用），"
                "请稍后重试或检查当前对话是否触发了模型的安全过滤。"
            )

        message = ChatCompletionMessage(role="assistant", content=full_content or None)
        result: dict[str, Any] = message.model_dump(exclude_none=True)
        if tool_calls_acc:
            result["tool_calls"] = [
                {
                    "id": tool_calls_acc[index]["id"],
                    "type": "function",
                    "function": {
                        "name": tool_calls_acc[index]["name"],
                        "arguments": tool_calls_acc[index]["arguments"],
                    },
                }
                for index in sorted(tool_calls_acc)
            ]

        full_reasoning = "".join(reasoning_parts)
        if full_reasoning:
            result["_reasoning"] = full_reasoning
        if reasoning_details_parts:
            result["_reasoning_details"] = reasoning_details_parts
        if full_reasoning or reasoning_details_parts or full_content or tool_calls_acc:
            blocks: list[dict[str, Any]] = []
            if full_reasoning or reasoning_details_parts:
                block: dict[str, Any] = {
                    "type": "thinking",
                    "thinking": full_reasoning,
                }
                if reasoning_details_parts:
                    block["details"] = reasoning_details_parts
                blocks.append(block)
            if full_content:
                blocks.append({"type": "text", "text": full_content})
            for index in sorted(tool_calls_acc):
                tool_call = tool_calls_acc[index]
                blocks.append(
                    {
                        "type": "tool_call",
                        "id": tool_call["id"],
                        "name": tool_call["name"],
                        "arguments": tool_call["arguments"],
                    }
                )
            result["_blocks"] = blocks
        if usage:
            result["_usage"] = usage.model_dump(exclude_none=True)
        if finish_reason:
            result["_finish_reason"] = finish_reason
        return result
