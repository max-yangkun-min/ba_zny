"""LLM completion wrapper using litellm for multi-provider support (streaming-only)."""

from __future__ import annotations

import logging
import os
from collections.abc import Callable
from pathlib import Path
from typing import Any

import litellm
from openai.types.chat import ChatCompletionMessage
from openai.types.chat.chat_completion_chunk import (
    ChoiceDelta,
    ChoiceDeltaToolCall,
    ChoiceDeltaToolCallFunction,
)
from openai.types import CompletionUsage

from .config import LLMProfile
from .tool_loader import ToolDef

logger = logging.getLogger(__name__)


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
        if m.get("content") is None:
            m["content"] = ""
        if m.get("role") == "tool" and not isinstance(m.get("content"), str):
            m["content"] = str(m.get("content", ""))
        result.append(m)
    return result


# ---------------------------------------------------------------------------
# Reasoning extraction (handles different provider field names)
# ---------------------------------------------------------------------------


def _extract_reasoning(delta: Any) -> str | None:
    """Extract reasoning/thinking text from a streaming delta.

    Different providers use different field names:
    - litellm standard: reasoning_content (named attribute)
    - vLLM fallback: reasoning (in model_extra, litellm bug #20246)
    - OpenRouter: reasoning (in model_extra)
    """
    if text := getattr(delta, "reasoning_content", None):
        return text
    extra = getattr(delta, "model_extra", None)
    if extra:
        return extra.get("reasoning") or extra.get("reasoning_content")
    return None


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
    """Call LLM via litellm with streaming and return the assistant message dict.

    Args:
        profile: LLM connection profile (model, api_base, api_key, headers).
        on_delta: Called with each ChoiceDelta as it arrives (content text).
        on_tool_call_created: Called with ChoiceDeltaToolCall when a tool call
                              name first appears in the stream.
        on_reasoning_delta: Called with reasoning text as it arrives.
    """
    sanitized = _sanitize_messages(messages)

    # Strip images only when litellm confidently knows the model lacks vision.
    # For unknown/custom models, pass through (let the provider handle it).
    try:
        model_known = litellm.get_model_info(model=profile.model) is not None
    except Exception:
        model_known = False
    if model_known and not litellm.supports_vision(model=profile.model):
        has_images = any(
            isinstance(m.get("content"), list)
            and any(
                isinstance(p, dict) and p.get("type") in ("image_url", "image")
                for p in m["content"]
            )
            for m in sanitized
        )
        if has_images:
            logger.warning(
                "Model %s does not support vision, stripping images",
                profile.model,
            )
            sanitized = _strip_images(sanitized)

    kwargs: dict[str, Any] = {
        "model": profile.model,
        "messages": sanitized,
        "stream": True,
        "stream_options": {"include_usage": True},
        "drop_params": profile.drop_params,
    }
    # When api_base is set, all endpoints are OpenAI-compatible.
    # custom_llm_provider tells litellm not to guess from the model string.
    if profile.api_base:
        kwargs["api_base"] = profile.api_base
        kwargs["custom_llm_provider"] = "openai"
    if profile.api_key:
        kwargs["api_key"] = profile.api_key
    if tool_defs:
        kwargs["tools"] = tools_to_openai_schema(tool_defs)

    # Build extra_headers from profile + session tracing
    headers = dict(profile.extra_headers) if profile.extra_headers else {}
    if session_id:
        headers["Helicone-Session-Id"] = session_id
        headers["Helicone-Session-Path"] = (
            session_path.replace("\n", " ").replace("\r", " ").encode("utf-8")
        )
        headers["Helicone-Session-Name"] = (
            session_name.replace("\n", " ").replace("\r", " ").encode("utf-8")
        )
    if headers:
        kwargs["extra_headers"] = headers

    # Accumulate content, reasoning, and tool_calls from stream deltas
    content_parts: list[str] = []
    reasoning_parts: list[str] = []
    # tool_calls indexed by position: {index: {"id": ..., "name": ..., "arguments": ...}}
    tool_calls_acc: dict[int, dict[str, str]] = {}
    usage: CompletionUsage | None = None
    finish_reason: str | None = None

    stream = await litellm.acompletion(**kwargs)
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
        reasoning_text = _extract_reasoning(delta)
        if reasoning_text:
            reasoning_parts.append(reasoning_text)
            if on_reasoning_delta:
                on_reasoning_delta(reasoning_text)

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
