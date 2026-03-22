"""Context compaction: detect when history is too long, summarize older messages."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

from ..config import LLMProfile
from ..events import EventHandler, emit
from ..llm import chat_completion


@dataclass
class CompactionSettings:
    enabled: bool = True
    context_window: int = 128_000
    reserve_tokens: int = 16_384
    keep_recent_tokens: int = 20_000


@dataclass
class CompactionResult:
    summary: str
    first_kept_index: int
    tokens_before: int
    files_read: list[str] = field(default_factory=list)
    files_modified: list[str] = field(default_factory=list)


COMPACTION_SUMMARY_PREFIX = "The conversation history before this point was compacted into the following summary:\n<summary>\n"
COMPACTION_SUMMARY_SUFFIX = "\n</summary>"

SUMMARIZATION_SYSTEM_PROMPT = """\
You are a context summarization assistant. Your job is to compress a conversation \
into a structured summary that preserves all critical information.

ONLY output the structured summary. Do NOT continue the conversation.

Output format (use these exact headings):

## Goal
What is the overall objective?

## Constraints & Preferences
Any rules, preferences, or constraints mentioned.

## Progress
- **Done**: What has been completed
- **In Progress**: What is currently being worked on
- **Blocked**: Any blockers or issues

## Key Decisions
Important decisions that were made and their rationale.

## Next Steps
What needs to happen next.

## Critical Context
Any other important context that must be preserved (variable values, file paths, \
error messages, etc.)."""

UPDATE_SUMMARIZATION_SYSTEM_PROMPT = """\
You are a context summarization assistant. You are given a PREVIOUS summary and \
NEW conversation messages. Update the summary to incorporate the new information.

Preserve all still-relevant information from the previous summary. \
Remove information that has been superseded.

ONLY output the updated structured summary using the same format as the previous summary."""


# ---------------------------------------------------------------------------
# Token estimation
# ---------------------------------------------------------------------------


def estimate_message_tokens(msg: dict[str, Any]) -> int:
    total_chars = 0
    content = msg.get("content", "")
    if isinstance(content, str):
        total_chars += len(content)
    elif isinstance(content, list):
        for part in content:
            if isinstance(part, dict):
                if part.get("type") == "text":
                    total_chars += len(part.get("text", ""))
                elif part.get("type") in ("image_url", "image"):
                    total_chars += 4800
    for tc in msg.get("tool_calls", []):
        fn = tc.get("function", {})
        total_chars += len(fn.get("name", ""))
        total_chars += len(fn.get("arguments", ""))
    return max(total_chars // 4, 1)


def estimate_context_tokens(history: list[dict[str, Any]]) -> int:
    last_usage_idx = -1
    last_usage_total = 0
    for i in range(len(history) - 1, -1, -1):
        usage = history[i].get("_usage")
        if usage and history[i].get("role") == "assistant":
            last_usage_idx = i
            last_usage_total = usage.get("total_tokens", 0) or (
                usage.get("prompt_tokens", 0) + usage.get("completion_tokens", 0)
            )
            break
    if last_usage_idx >= 0 and last_usage_total > 0:
        trailing = sum(
            estimate_message_tokens(history[j])
            for j in range(last_usage_idx + 1, len(history))
        )
        return last_usage_total + trailing
    return sum(estimate_message_tokens(m) for m in history)


# ---------------------------------------------------------------------------
# Cut point
# ---------------------------------------------------------------------------


def find_cut_point(
    history: list[dict[str, Any]],
    start_index: int,
    end_index: int,
    keep_recent_tokens: int,
) -> int:
    accumulated = 0
    cut_idx = end_index
    for i in range(end_index - 1, start_index - 1, -1):
        accumulated += estimate_message_tokens(history[i])
        if accumulated >= keep_recent_tokens:
            cut_idx = i + 1
            break
    else:
        return start_index
    while cut_idx < end_index and history[cut_idx].get("role") == "tool":
        cut_idx += 1
    return cut_idx


# ---------------------------------------------------------------------------
# File operation tracking
# ---------------------------------------------------------------------------


def _extract_file_ops(
    history: list[dict[str, Any]], end_index: int
) -> tuple[list[str], list[str]]:
    read_files: set[str] = set()
    modified_files: set[str] = set()
    call_map: dict[str, tuple[str, str]] = {}
    for msg in history[:end_index]:
        if msg.get("role") != "assistant":
            continue
        for tc in msg.get("tool_calls", []):
            fn = tc.get("function", {})
            call_map[tc["id"]] = (fn.get("name", ""), fn.get("arguments", "{}"))
    for name, args_str in call_map.values():
        try:
            args = json.loads(args_str) if args_str.strip() else {}
        except json.JSONDecodeError:
            continue
        file_path = args.get("file_path", "")
        if not file_path:
            continue
        if name == "Read":
            read_files.add(file_path)
        elif name in ("Write", "Edit"):
            modified_files.add(file_path)
    read_files -= modified_files
    return sorted(read_files), sorted(modified_files)


# ---------------------------------------------------------------------------
# Summarization
# ---------------------------------------------------------------------------


def _serialize_messages_for_summary(messages: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for msg in messages:
        role = msg.get("role", "unknown")
        content = msg.get("content", "")
        if role == "system":
            lines.append(f"[System]: {content[:500]}")
        elif role == "user":
            lines.append(f"[User]: {content}")
        elif role == "assistant":
            if content:
                lines.append(f"[Assistant]: {content}")
            for tc in msg.get("tool_calls", []):
                fn = tc.get("function", {})
                lines.append(
                    f"[Assistant calls {fn.get('name', '?')}({fn.get('arguments', '')[:200]})]"
                )
        elif role == "tool":
            result = content if isinstance(content, str) else str(content)
            if len(result) > 500:
                result = result[:500] + "..."
            lines.append(f"[Tool result]: {result}")
    return "\n".join(lines)


async def generate_summary(
    profile: LLMProfile,
    messages_to_summarize: list[dict[str, Any]],
    previous_summary: str | None = None,
    *,
    session_id: str = "",
    session_path: str = "",
    session_name: str = "",
) -> str:
    conversation_text = _serialize_messages_for_summary(messages_to_summarize)
    if previous_summary:
        system = UPDATE_SUMMARIZATION_SYSTEM_PROMPT
        user_content = (
            f"## Previous Summary\n\n{previous_summary}\n\n"
            f"## New Conversation\n\n<conversation>\n{conversation_text}\n</conversation>\n\n"
            f"Please update the summary to incorporate the new information."
        )
    else:
        system = SUMMARIZATION_SYSTEM_PROMPT
        user_content = (
            f"<conversation>\n{conversation_text}\n</conversation>\n\n"
            f"Please create a structured summary of this conversation."
        )
    result = await chat_completion(
        profile,
        [
            {"role": "system", "content": system},
            {"role": "user", "content": user_content},
        ],
        session_id=session_id,
        session_path=f"{session_path}/compaction",
        session_name=session_name,
    )
    return result.get("content", "(empty summary)")


# ---------------------------------------------------------------------------
# Main compaction
# ---------------------------------------------------------------------------


async def compact(
    profile: LLMProfile,
    history: list[dict[str, Any]],
    settings: CompactionSettings | None = None,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    *,
    session_path: str = "",
    session_name: str = "",
    loop_name: str = "root",
) -> CompactionResult | None:
    if settings is None:
        settings = CompactionSettings()

    context_tokens = estimate_context_tokens(history)
    threshold = settings.context_window - settings.reserve_tokens
    if not settings.enabled or context_tokens <= threshold:
        return None

    emit(
        event_handler,
        "system:compaction:start",
        session_id,
        estimated_tokens=context_tokens,
        threshold=threshold,
        loop_name=loop_name,
    )

    system_start = 1 if history and history[0].get("role") == "system" else 0
    first_kept = find_cut_point(
        history, system_start, len(history), settings.keep_recent_tokens
    )
    if first_kept <= system_start + 1:
        return None

    files_read, files_modified = _extract_file_ops(history, first_kept)

    previous_summary: str | None = None
    for msg in history[system_start:first_kept]:
        content = msg.get("content", "")
        if isinstance(content, str) and COMPACTION_SUMMARY_PREFIX in content:
            start = content.find("<summary>") + len("<summary>")
            end = content.find("</summary>")
            if start > 0 and end > start:
                previous_summary = content[start:end].strip()
            break

    summary = await generate_summary(
        profile,
        history[system_start:first_kept],
        previous_summary=previous_summary,
        session_id=session_id,
        session_path=session_path,
        session_name=session_name,
    )

    if files_read or files_modified:
        parts: list[str] = []
        if files_read:
            parts.append("\n<read-files>\n" + "\n".join(files_read) + "\n</read-files>")
        if files_modified:
            parts.append(
                "\n<modified-files>\n"
                + "\n".join(files_modified)
                + "\n</modified-files>"
            )
        summary += "\n" + "\n".join(parts)

    result = CompactionResult(
        summary=summary,
        first_kept_index=first_kept,
        tokens_before=context_tokens,
        files_read=files_read,
        files_modified=files_modified,
    )
    emit(
        event_handler,
        "system:compaction:end",
        session_id,
        before_tokens=context_tokens,
        after_tokens=len(summary) // 4,
        summary_len=len(summary),
        loop_name=loop_name,
    )
    return result


def apply_compaction(
    history: list[dict[str, Any]], result: CompactionResult
) -> list[dict[str, Any]]:
    new_history: list[dict[str, Any]] = []
    if history and history[0].get("role") == "system":
        new_history.append(history[0])
    new_history.append(
        {
            "role": "user",
            "content": f"{COMPACTION_SUMMARY_PREFIX}{result.summary}{COMPACTION_SUMMARY_SUFFIX}\n\n"
            f"[Compacted from ~{result.tokens_before:,} tokens]",
        }
    )
    new_history.extend(history[result.first_kept_index :])
    return new_history
