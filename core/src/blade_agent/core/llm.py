"""LLM completion wrapper for OpenAI-compatible chat completions."""

from __future__ import annotations

import logging
import os
from collections.abc import Callable
from pathlib import Path
from typing import Any

import httpx
from openai import AsyncOpenAI, OpenAI
from openai.types import CompletionUsage
from openai.types.chat import ChatCompletionMessage, ChatCompletionUserMessageParam
from openai.types.chat.chat_completion_chunk import (
    ChoiceDelta,
    ChoiceDeltaToolCall,
    ChoiceDeltaToolCallFunction,
)

from .config import LLMProfile, get_ssl_verify
from .openai_compat import OpenAICompat, resolve_compat
from .tool_loader import ToolDef

logger = logging.getLogger(__name__)

_LLM_STARTUP_FAILURE_MESSAGE = "LLM自检失败"


def tools_to_openai_schema(tool_defs: list[ToolDef]) -> list[dict]:
    """Convert ToolDef list to OpenAI tools parameter format."""
    return [
        {
            "type": "function",
            "function": {
                "name": td.name,
                "description": td.description,
                "parameters": td.parameters,
            },
        }
        for td in tool_defs
    ]


def _sanitize_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Ensure all messages are well-formed for the LLM API.

    Only copies messages that actually need modification to reduce allocations.
    """
    result = []
    for msg in messages:
        needs_copy = (
            "_usage" in msg
            or "_finish_reason" in msg
            or "_reasoning" in msg
            or "_reasoning_details" in msg
            or "_blocks" in msg
            or msg.get("content") is None
            or (msg.get("role") == "tool" and not isinstance(msg.get("content"), str))
        )
        if not needs_copy:
            result.append(msg)
            continue
        m = dict(msg)
        m.pop("_usage", None)
        m.pop("_finish_reason", None)
        m.pop("_reasoning", None)
        m.pop("_reasoning_details", None)
        m.pop("_blocks", None)
        if m.get("content") is None:
            m["content"] = ""
        if m.get("role") == "tool" and not isinstance(m.get("content"), str):
            m["content"] = str(m.get("content", ""))
        result.append(m)
    return result


# ---------------------------------------------------------------------------
# Reasoning extraction (handles different provider field names)
# ---------------------------------------------------------------------------


def _extract_reasoning(delta: Any, compat: OpenAICompat) -> str | None:
    """Extract reasoning/thinking text from a streaming delta."""
    for field in compat.reasoning_fields:
        if text := getattr(delta, field, None):
            return str(text)
    extra = getattr(delta, "model_extra", None) or {}
    if extra:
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
            return [d for d in details if isinstance(d, dict)]
    extra = getattr(delta, "model_extra", None) or {}
    for field in compat.reasoning_details_fields:
        details = extra.get(field)
        if isinstance(details, list):
            return [d for d in details if isinstance(d, dict)]
    return []


# ---------------------------------------------------------------------------
# Vision capability check and image stripping
# ---------------------------------------------------------------------------


def _strip_images(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Remove image content blocks from messages for non-vision models."""
    result = []
    for msg in messages:
        content = msg.get("content")
        if not isinstance(content, list):
            result.append(msg)
            continue
        filtered = [
            part
            for part in content
            if not isinstance(part, dict)
            or part.get("type") not in ("image_url", "image")
        ]
        if not filtered:
            # All content was images, replace with placeholder text
            result.append(
                {**msg, "content": "[image removed: model does not support vision]"}
            )
        elif len(filtered) != len(content):
            result.append({**msg, "content": filtered})
        else:
            result.append(msg)
    return result


def _prepare_messages_for_request(
    messages: list[dict[str, Any]], compat: OpenAICompat
) -> list[dict[str, Any]]:
    prepared = [dict(msg) for msg in messages]
    if not compat.supports_image_input:
        has_images = any(
            isinstance(m.get("content"), list)
            and any(
                isinstance(p, dict) and p.get("type") in ("image_url", "image")
                for p in m["content"]
            )
            for m in prepared
        )
        if has_images:
            logger.warning("Model does not support vision, stripping images")
            prepared = _strip_images(prepared)

    result: list[dict[str, Any]] = []
    for msg in prepared:
        converted = dict(msg)
        if msg.get("role") == "assistant" and compat.requires_reasoning_replay:
            reasoning = msg.get("_reasoning") or msg.get("reasoning")
            reasoning_details = msg.get("_reasoning_details") or msg.get(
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
                if isinstance(content, str):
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
    tool_defs: list[ToolDef] | None,
    compat: OpenAICompat,
) -> tuple[dict[str, Any], dict[str, Any]]:
    kwargs: dict[str, Any] = {
        "model": profile.model,
        "messages": messages,
        "stream": True,
    }
    if compat.supports_stream_usage:
        kwargs["stream_options"] = {"include_usage": True}
    if tool_defs:
        kwargs["tools"] = tools_to_openai_schema(tool_defs)

    extra_body: dict[str, Any] = {}
    thinking_extra, thinking_kwargs = compat.build_thinking_params(
        profile.enable_thinking
    )
    extra_body.update(thinking_extra)
    kwargs.update(thinking_kwargs)

    if profile.provider_order and "openrouter.ai" in (profile.api_base or "").lower():
        extra_body["provider"] = {
            "order": profile.provider_order,
        }

    request_options: dict[str, Any] = {}
    if extra_body:
        request_options["extra_body"] = extra_body
    return kwargs, request_options


def check_llm_startup(profile: LLMProfile) -> None:
    """Fail fast when the configured LLM is unavailable at startup."""
    if not profile.model or not profile.api_key:
        raise RuntimeError(_LLM_STARTUP_FAILURE_MESSAGE)

    startup_messages: list[ChatCompletionUserMessageParam] = [
        {"role": "user", "content": "ping"}
    ]

    try:
        with httpx.Client(
            verify=get_ssl_verify(),
            timeout=httpx.Timeout(30, connect=10),
        ) as http_client:
            client = OpenAI(
                api_key=profile.api_key or "EMPTY",
                base_url=profile.api_base or None,
                default_headers=profile.extra_headers or None,
                http_client=http_client,
            )
            client.chat.completions.create(
                model=profile.model,
                messages=startup_messages,
                max_tokens=1,
            )
    except Exception as exc:
        logger.exception(
            "LLM startup check failed. model=%s base_url=%s",
            profile.model,
            profile.api_base or "default",
        )
        raise RuntimeError(_LLM_STARTUP_FAILURE_MESSAGE) from exc


# ---------------------------------------------------------------------------
# Main completion function
# ---------------------------------------------------------------------------


async def chat_completion(
    profile: LLMProfile,
    messages: list[dict[str, Any]],
    tool_defs: list[ToolDef] | None = None,
    *,
    session_id: str = "",
    session_path: str = "",
    session_name: str = "",
    on_delta: Callable[[ChoiceDelta], None] | None = None,
    on_tool_call_created: Callable[[ChoiceDeltaToolCall], None] | None = None,
    on_reasoning_delta: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Call an OpenAI-compatible model with streaming and return assistant message dict.

    Args:
        profile: LLM connection profile (model, api_base, api_key, headers).
        on_delta: Called with each ChoiceDelta as it arrives (content text).
        on_tool_call_created: Called with ChoiceDeltaToolCall when a tool call
                              name first appears in the stream.
        on_reasoning_delta: Called with reasoning text as it arrives.
    """
    compat = resolve_compat(profile.model, profile.api_base, profile.backend)
    sanitized = _prepare_messages_for_request(messages, compat)
    kwargs, request_options = _build_request_kwargs(
        profile, sanitized, tool_defs, compat
    )

    # Build extra_headers from profile + session tracing
    headers = dict(profile.extra_headers) if profile.extra_headers else {}
    if session_id:
        headers["Helicone-Session-Id"] = session_id
        headers["Helicone-Session-Path"] = (  # type: ignore[assignment]
            session_path.replace("\n", " ").replace("\r", " ").encode("utf-8")
        )
        headers["Helicone-Session-Name"] = (  # type: ignore[assignment]
            session_name.replace("\n", " ").replace("\r", " ").encode("utf-8")
        )
    # Accumulate content, reasoning, and tool_calls from stream deltas
    content_parts: list[str] = []
    reasoning_parts: list[str] = []
    reasoning_details_parts: list[dict[str, Any]] = []
    # tool_calls indexed by position: {index: {"id": ..., "name": ..., "arguments": ...}}
    tool_calls_acc: dict[int, dict[str, str]] = {}
    usage: CompletionUsage | None = None
    finish_reason: str | None = None

    async with httpx.AsyncClient(verify=get_ssl_verify(), timeout=httpx.Timeout(300, connect=10)) as http_client:
        client = AsyncOpenAI(
            api_key=profile.api_key or "EMPTY",
            base_url=profile.api_base or None,
            default_headers=headers or None,
            http_client=http_client,
        )

        stream = await client.chat.completions.create(
            **kwargs,
            extra_body=request_options.get("extra_body", None),
        )
        async for chunk in stream:
            # Usage arrives in the final chunk (choices may be empty)
            chunk_usage = getattr(chunk, "usage", None)
            if chunk_usage:
                usage = chunk_usage

            if not chunk.choices:
                continue

            choice = chunk.choices[0]
            delta = choice.delta

            if choice.finish_reason:
                finish_reason = choice.finish_reason

            # Reasoning content
            reasoning_text = _extract_reasoning(delta, compat)
            if reasoning_text:
                reasoning_parts.append(reasoning_text)
                if on_reasoning_delta:
                    on_reasoning_delta(reasoning_text)
            reasoning_details = _extract_reasoning_details(delta, compat)
            if reasoning_details:
                reasoning_details_parts.extend(reasoning_details)

            # Text content
            if delta.content:
                content_parts.append(delta.content)
                if on_delta:
                    on_delta(delta)

            # Tool calls (streamed incrementally)
            if delta.tool_calls:
                for tc_delta in delta.tool_calls:
                    idx = tc_delta.index
                    if idx not in tool_calls_acc:
                        tool_calls_acc[idx] = {"id": "", "name": "", "arguments": ""}
                    acc = tool_calls_acc[idx]
                    if tc_delta.id:
                        acc["id"] = tc_delta.id
                    if tc_delta.function:
                        if tc_delta.function.name:
                            acc["name"] = tc_delta.function.name
                            # Notify with full ChoiceDeltaToolCall object
                            if on_tool_call_created:
                                snapshot = ChoiceDeltaToolCall(
                                    index=idx,
                                    id=acc["id"],
                                    type="function",
                                    function=ChoiceDeltaToolCallFunction(
                                        name=acc["name"],
                                        arguments="",
                                    ),
                                )
                                on_tool_call_created(snapshot)
                        if tc_delta.function.arguments:
                            acc["arguments"] += tc_delta.function.arguments

    full_content = "".join(content_parts)

    # Debug: dump raw stream content to file for diagnosis
    if os.environ.get("AGENT_STREAM_DEBUG"):
        _dump_stream_debug(content_parts, tool_calls_acc, full_content, session_path)

    if not full_content and not tool_calls_acc:
        logger.warning(
            "LLM returned empty content and no tool_calls. model=%s",
            profile.model,
        )

    # Build ChatCompletionMessage and serialize
    message = ChatCompletionMessage(role="assistant", content=full_content or None)
    result: dict[str, Any] = message.model_dump(exclude_none=True)

    if tool_calls_acc:
        result["tool_calls"] = [
            {
                "id": tool_calls_acc[idx]["id"],
                "type": "function",
                "function": {
                    "name": tool_calls_acc[idx]["name"],
                    "arguments": tool_calls_acc[idx]["arguments"],
                },
            }
            for idx in sorted(tool_calls_acc)
        ]

    # Attach metadata for consumers (stripped before sending back to API)
    full_reasoning = "".join(reasoning_parts)
    if full_reasoning:
        result["_reasoning"] = full_reasoning
    if reasoning_details_parts:
        result["_reasoning_details"] = reasoning_details_parts
    if full_reasoning or reasoning_details_parts or full_content or tool_calls_acc:
        blocks: list[dict[str, Any]] = []
        if full_reasoning or reasoning_details_parts:
            block: dict[str, Any] = {"type": "thinking", "thinking": full_reasoning}
            if reasoning_details_parts:
                block["details"] = reasoning_details_parts
            blocks.append(block)
        if full_content:
            blocks.append({"type": "text", "text": full_content})
        if tool_calls_acc:
            for idx in sorted(tool_calls_acc):
                tc = tool_calls_acc[idx]
                blocks.append(
                    {
                        "type": "tool_call",
                        "id": tc["id"],
                        "name": tc["name"],
                        "arguments": tc["arguments"],
                    }
                )
        result["_blocks"] = blocks
    if usage:
        result["_usage"] = usage.model_dump(exclude_none=True)
    if finish_reason:
        result["_finish_reason"] = finish_reason

    return result


def _dump_stream_debug(
    content_parts: list[str],
    tool_calls_acc: dict[int, dict[str, str]],
    full_content: str,
    session_path: str,
) -> None:
    """Write raw stream data to a debug file for diagnosis."""
    debug_dir = Path("logs/stream_debug")
    debug_dir.mkdir(parents=True, exist_ok=True)

    safe_name = session_path.replace("/", "_").strip("_") or "unknown"
    path = debug_dir / f"{safe_name}.md"

    with path.open("a", encoding="utf-8") as f:
        f.write(f"# Stream: {session_path}\n\n")
        f.write(
            f"## Chunks ({len(content_parts)} parts, {len(full_content)} chars total)\n\n"
        )
        for i, part in enumerate(content_parts):
            f.write(f"[chunk {i:03d}] ({len(part)} chars): {part!r}\n")
        f.write(f"\n## Full content\n\n```\n{full_content}\n```\n\n")
        if tool_calls_acc:
            f.write(f"## Tool calls ({len(tool_calls_acc)})\n\n")
            for idx in sorted(tool_calls_acc):
                tc = tool_calls_acc[idx]
                f.write(f"- [{idx}] {tc['name']}({tc['arguments'][:200]}...)\n")
        f.write("\n---\n\n")
