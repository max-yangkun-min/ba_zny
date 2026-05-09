"""Extracted chat history and attachment helpers."""

from __future__ import annotations

import base64
import mimetypes
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler, emit

from .._tool_bridge_meta import extract_tool_bridge_payload
from .._tool_ui_meta import extract_tool_ui_payload

_IMAGE_ATTACHMENT_RE = re.compile(
    r"\[附件:\s*([^\]]+)\](?:\s*已上传到工作区路径:\s*([^\r\n]+))?"
)
_IMAGE_ATTACHMENT_EXTENSIONS = {
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".bmp",
}
_IMAGE_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024


@dataclass(frozen=True, slots=True)
class RuntimeEntryNormalization:
    entry: dict[str, Any]
    turn_id: str | None = None
    ui: dict[str, Any] | None = None
    bridges: tuple[dict[str, Any], ...] = ()


def _sanitize_tool_ui_in_place(entry: dict[str, Any]) -> dict[str, Any] | None:
    """If `entry` is a raw tool message carrying `_meta.ui`, sanitize its
    content in place and return the extracted ui payload; otherwise return None.

    core/runtime/loop.py passes raw message dicts to on_entry (not wrapped
    `{kind:"message", ...}` entries), so we key off `role` directly. Mutating
    `entry["content"]` before persistence ensures both the in-memory conversation
    (consumed by the next LLM turn) and the jsonl row (written by the subsequent
    `_persist_runtime_entry`) drop `_meta`.
    """
    if entry.get("kind") is not None:
        return None
    if entry.get("role") != "tool":
        return None
    content = entry.get("content")
    if not isinstance(content, str):
        return None
    sanitized, ui = extract_tool_ui_payload(content)
    if ui is None:
        return None
    entry["content"] = sanitized
    return ui


def _sanitize_tool_bridge_in_place(entry: dict[str, Any]) -> list[dict[str, Any]] | None:
    if entry.get("kind") is not None:
        return None
    if entry.get("role") != "tool":
        return None
    content = entry.get("content")
    if not isinstance(content, str):
        return None
    sanitized, bridges = extract_tool_bridge_payload(content)
    if bridges is None:
        return None
    entry["content"] = sanitized
    return bridges


def normalize_runtime_entry_in_place(entry: dict[str, Any]) -> RuntimeEntryNormalization:
    """Canonicalize one runtime entry before it enters live/history context.

    Tool UI/bridge payloads are split into side-channel entries, while the
    returned/mutated entry remains the compact LLM-visible message.
    """
    turn_id = (
        str(entry.pop("_turn_id"))
        if isinstance(entry.get("_turn_id"), str)
        else None
    )
    ui = _sanitize_tool_ui_in_place(entry)
    bridges = _sanitize_tool_bridge_in_place(entry) or []
    return RuntimeEntryNormalization(
        entry=entry,
        turn_id=turn_id,
        ui=ui,
        bridges=tuple(dict(bridge) for bridge in bridges),
    )


def _emit_and_persist_tool_ui(
    entry: dict[str, Any],
    ui: dict[str, Any],
    *,
    history_store: Any,
    current_branch_tip_ref: list[str | None],
    session_id: str,
    event_handler: EventHandler | None,
    loop_name: str = "root",
) -> None:
    tool_call_id = str(entry.get("tool_call_id") or "")
    _persist_runtime_entry(
        history_store,
        {
            "kind": "tool_ui",
            "loop_name": loop_name,
            "data": {"tool_call_id": tool_call_id, "ui": ui},
        },
        current_branch_tip_ref=current_branch_tip_ref,
    )
    if event_handler is not None and tool_call_id:
        emit(
            event_handler,
            "loop:tool_ui",
            session_id,
            loop_name=loop_name,
            tool_call_id=tool_call_id,
            ui=ui,
        )


def _emit_and_persist_tool_bridge(
    entry: dict[str, Any],
    bridges: list[dict[str, Any]],
    *,
    history_store: Any,
    current_branch_tip_ref: list[str | None],
    session_id: str,
    event_handler: EventHandler | None,
    loop_name: str = "root",
) -> None:
    tool_call_id = str(entry.get("tool_call_id") or "")
    for bridge in bridges:
        bridge_entry = {
            "tool_call_id": tool_call_id,
            "bridge": dict(bridge),
        }
        _persist_runtime_entry(
            history_store,
            {
                "kind": "tool_bridge",
                "loop_name": loop_name,
                "data": bridge_entry,
            },
            current_branch_tip_ref=current_branch_tip_ref,
        )
        if event_handler is not None:
            emit(event_handler, "loop:tool_bridge", session_id, loop_name=loop_name, **bridge_entry)


def _persist_runtime_entry(
    history_store: Any,
    entry: dict[str, Any],
    *,
    current_branch_tip_ref: list[str | None],
) -> str:
    if isinstance(entry.get("kind"), str):
        payload = dict(entry)
        payload.setdefault("loop_name", "root")
    else:
        payload = {
            "kind": "message",
            "loop_name": "root",
            "message": entry,
        }
    entry_id = history_store.append(
        payload,
        branch_tip=current_branch_tip_ref[0],
    )
    current_branch_tip_ref[0] = entry_id
    return entry_id


def _build_image_attachment_parts(
    text: str,
    session_dir: Path,
    seen_paths: set[str],
) -> list[dict[str, Any]]:
    image_parts: list[dict[str, Any]] = []
    session_root = session_dir.resolve()
    for match in _IMAGE_ATTACHMENT_RE.finditer(text):
        relative_path = (match.group(2) or match.group(1) or "").strip()
        if not relative_path or relative_path in seen_paths:
            continue
        if Path(relative_path).suffix.lower() not in _IMAGE_ATTACHMENT_EXTENSIONS:
            continue
        candidate = Path(relative_path)
        if candidate.is_absolute() or any(part == ".." for part in candidate.parts):
            continue
        try:
            resolved = (session_root / candidate).resolve()
            resolved.relative_to(session_root)
            if resolved.stat().st_size > _IMAGE_ATTACHMENT_MAX_BYTES:
                continue
            payload = resolved.read_bytes()
        except (OSError, ValueError):
            continue

        mime_type, _ = mimetypes.guess_type(relative_path)
        if not mime_type or not mime_type.startswith("image/"):
            mime_type = "image/png"
        encoded = base64.b64encode(payload).decode("ascii")
        image_parts.append(
            {
                "type": "image_url",
                "image_url": {"url": f"data:{mime_type};base64,{encoded}"},
            }
        )
        seen_paths.add(relative_path)
    return image_parts


def _inject_image_attachments(message: Any, session_dir: Path) -> Any:
    if isinstance(message, str):
        image_parts = _build_image_attachment_parts(message, session_dir, set())
        if not image_parts:
            return message
        return [{"type": "text", "text": message}, *image_parts]

    if isinstance(message, list):
        seen_paths: set[str] = set()
        image_parts: list[dict[str, Any]] = []
        for part in message:
            if not isinstance(part, dict) or part.get("type") != "text":
                continue
            text = part.get("text")
            if isinstance(text, str):
                image_parts.extend(
                    _build_image_attachment_parts(text, session_dir, seen_paths)
                )
        if not image_parts:
            return message
        return [*message, *image_parts]

    return message
