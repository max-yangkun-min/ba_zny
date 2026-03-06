"""Thin wrapper around OpenAI chat completions (streaming-only), with optional Helicone session tracing."""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any, Callable

from openai import AsyncOpenAI
from openai.types.chat import ChatCompletionMessage
from openai.types.chat.chat_completion_chunk import (
    ChoiceDelta,
    ChoiceDeltaToolCall,
    ChoiceDeltaToolCallFunction,
)
from openai.types import CompletionUsage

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
    """Ensure all messages are well-formed for the OpenAI API.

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


async def chat_completion(
    client: AsyncOpenAI,
    model: str,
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
    """Call chat completions API with streaming and return the assistant message dict.

    Args:
        on_delta: Called with each ChoiceDelta as it arrives (content text).
        on_tool_call_created: Called with ChoiceDeltaToolCall when a tool call
                              name first appears in the stream.
    """
    kwargs: dict[str, Any] = {
        "model": model,
        "messages": _sanitize_messages(messages),
        "stream": True,
        "stream_options": {"include_usage": True},
        # Ask providers (e.g. OpenRouter) to return reasoning/thinking tokens.
        # Providers that don't support this field simply ignore it.
        "extra_body": {"include_reasoning": True},
    }
    if tool_defs:
        kwargs["tools"] = tools_to_openai_schema(tool_defs)

    if session_id:
        kwargs["extra_headers"] = {
            "Helicone-Session-Id": session_id,
            "Helicone-Session-Path": session_path.replace("\n", " ")
            .replace("\r", " ")
            .encode("utf-8"),
            "Helicone-Session-Name": session_name.replace("\n", " ")
            .replace("\r", " ")
            .encode("utf-8"),
        }

    # Accumulate content, reasoning, and tool_calls from stream deltas
    content_parts: list[str] = []
    reasoning_parts: list[str] = []
    # tool_calls indexed by position: {index: {"id": ..., "name": ..., "arguments": ...}}
    tool_calls_acc: dict[int, dict[str, str]] = {}
    usage: CompletionUsage | None = None
    finish_reason: str | None = None

    stream = await client.chat.completions.create(**kwargs)
    async for chunk in stream:
        # Usage arrives in the final chunk (choices may be empty)
        if chunk.usage:
            usage = chunk.usage

        if not chunk.choices:
            continue

        choice = chunk.choices[0]
        delta = choice.delta

        if choice.finish_reason:
            finish_reason = choice.finish_reason

        # Reasoning content (e.g. MiniMax M2.5, DeepSeek R1)
        # Different providers use different field names:
        # - DeepSeek native: reasoning_content (named attribute)
        # - OpenRouter: reasoning (in model_extra, since OpenAI SDK doesn't define it)
        reasoning_text = getattr(delta, "reasoning_content", None)
        if not reasoning_text and hasattr(delta, "model_extra") and delta.model_extra:
            reasoning_text = delta.model_extra.get(
                "reasoning"
            ) or delta.model_extra.get("reasoning_content")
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
            model,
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
