"""Extracted chat history and attachment helpers."""

from __future__ import annotations

import base64
import mimetypes
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler, emit

from .._tool_bridge_meta import extract_tool_bridge_payload
from .._tool_ui_meta import extract_tool_ui_payload

from ..sessions.image_assets import IMAGE_ATTACHMENT_RE as _IMAGE_ATTACHMENT_RE

_IMAGE_ATTACHMENT_EXTENSIONS = {
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".bmp",
}
_IMAGE_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024
_IMAGE_PART_TYPES = frozenset({"image_url", "image"})
IMAGE_PART_INDICES_FIELD = "_image_part_indices"


@dataclass(frozen=True, slots=True)
class RuntimeEntryNormalization:
    entry: dict[str, Any]
    turn_id: str | None = None
    ui: dict[str, Any] | None = None
    bridges: tuple[dict[str, Any], ...] = ()


@dataclass(frozen=True, slots=True)
class ImageAttachmentPolicy:
    supports_image_input: bool = True


def _sanitize_tool_ui_in_place(entry: dict[str, Any]) -> dict[str, Any] | None:
    """Sanitize a raw tool message in place and return its optional UI payload.

    CLI call receipts are removed even when the tool does not produce UI.

    core/runtime/loop.py passes raw message dicts to on_entry (not wrapped
    `{kind:"message", ...}` entries), so we key off `role` directly. Mutating
    `entry["content"]` before persistence ensures both the in-memory conversation
    (consumed by the next LLM turn) and the jsonl row (written by the subsequent
    `_persist_runtime_entry`) drop UI payloads and CLI receipts.
    """
    if entry.get("kind") is not None:
        return None
    if entry.get("role") != "tool":
        return None
    content = entry.get("content")
    if not isinstance(content, str):
        return None
    sanitized, ui = extract_tool_ui_payload(content)
    entry["content"] = sanitized
    return ui


def _sanitize_tool_bridge_in_place(
    entry: dict[str, Any],
) -> list[dict[str, Any]] | None:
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


def with_persisted_tool_display_names(
    entry: dict[str, Any],
    display_name_resolver: Callable[[str], str] | None,
) -> dict[str, Any]:
    """Enrich the persisted copy without adding provider-private message fields."""
    persisted = dict(entry)
    if entry.get("role") != "assistant" or display_name_resolver is None:
        return persisted
    tool_calls = entry.get("tool_calls")
    if not isinstance(tool_calls, list):
        return persisted
    persisted_tool_calls: list[Any] = []
    for tool_call in tool_calls:
        if not isinstance(tool_call, dict):
            persisted_tool_calls.append(tool_call)
            continue
        persisted_tool_call = dict(tool_call)
        function = tool_call.get("function")
        if isinstance(function, dict):
            tool_name = str(function.get("name") or "")
            if tool_name:
                persisted_tool_call["display_name"] = (
                    display_name_resolver(tool_name) or tool_name
                )
        persisted_tool_calls.append(persisted_tool_call)
    persisted["tool_calls"] = persisted_tool_calls
    return persisted


def normalize_runtime_entry_in_place(
    entry: dict[str, Any],
) -> RuntimeEntryNormalization:
    """Canonicalize one runtime entry before it enters live/history context.

    Tool UI/bridge payloads are split into side-channel entries, while the
    returned/mutated entry remains the compact LLM-visible message.
    """
    turn_id = (
        str(entry.pop("_turn_id")) if isinstance(entry.get("_turn_id"), str) else None
    )
    ui = _sanitize_tool_ui_in_place(entry)
    bridges = _sanitize_tool_bridge_in_place(entry) or []
    annotate_image_part_indices(entry)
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
) -> list[dict[str, Any]]:
    """Return durable deliveries so async callers can emit on their own loop."""
    deliveries = []
    tool_call_id = str(entry.get("tool_call_id") or "")
    for bridge in bridges:
        bridge_entry = {
            "tool_call_id": tool_call_id,
            "bridge": dict(bridge),
        }
        delivery_id = _persist_runtime_entry(
            history_store,
            {
                "kind": "tool_bridge",
                "loop_name": loop_name,
                "data": bridge_entry,
            },
            current_branch_tip_ref=current_branch_tip_ref,
        )
        delivery = {"loop_name": loop_name, "delivery_id": delivery_id, **bridge_entry}
        deliveries.append(delivery)
        if event_handler is not None:
            emit(
                event_handler,
                "loop:tool_bridge",
                session_id,
                **delivery,
            )
    return deliveries


def _persist_runtime_entry(
    history_store: Any,
    entry: dict[str, Any],
    *,
    current_branch_tip_ref: list[str | None],
) -> str:
    if isinstance(entry.get("kind"), str):
        payload = dict(entry)
        payload.setdefault("loop_name", "root")
        message = payload.get("message")
        if isinstance(message, dict):
            annotate_image_part_indices(message)
    else:
        annotate_image_part_indices(entry)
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


def annotate_image_part_indices(message: dict[str, Any]) -> dict[str, Any]:
    """Record image part positions for fast request-time text-model downgrade."""
    content = message.get("content")
    if not isinstance(content, list):
        message.pop(IMAGE_PART_INDICES_FIELD, None)
        return message

    indices = [
        index
        for index, part in enumerate(content)
        if isinstance(part, dict) and part.get("type") in _IMAGE_PART_TYPES
    ]
    if indices:
        message[IMAGE_PART_INDICES_FIELD] = indices
    else:
        message.pop(IMAGE_PART_INDICES_FIELD, None)
    return message


def _image_omitted_text(relative_path: str, reason: str) -> str:
    return (
        f"[图片未发送给模型: {relative_path}]\n"
        f"原因: {reason}。图片已保存到工作区路径: {relative_path}"
    )


def _build_image_attachment_parts(
    text: str,
    session_dir: Path,
    seen_paths: set[str],
    *,
    policy: ImageAttachmentPolicy | None = None,
) -> tuple[list[dict[str, Any]], list[str]]:
    policy = policy or ImageAttachmentPolicy()
    image_parts: list[dict[str, Any]] = []
    omitted_texts: list[str] = []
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
            if not policy.supports_image_input:
                omitted_texts.append(
                    _image_omitted_text(relative_path, "当前模型不支持图片输入")
                )
                seen_paths.add(relative_path)
                continue
            if resolved.stat().st_size > _IMAGE_ATTACHMENT_MAX_BYTES:
                omitted_texts.append(
                    _image_omitted_text(relative_path, "图片文件超过大小限制")
                )
                seen_paths.add(relative_path)
                continue
            payload = resolved.read_bytes()
        except (OSError, ValueError):
            continue

        mime_type, _ = mimetypes.guess_type(relative_path)
        if not mime_type or not mime_type.startswith("image/"):
            mime_type = "image/png"
        from ..sessions.image_assets import current_image_store
        store = current_image_store.get()
        if store is not None:
            part = store.put(payload)
            part["image_url"]["source_path"] = relative_path
            image_parts.append(part)
            seen_paths.add(relative_path)
            continue
        encoded = base64.b64encode(payload).decode("ascii")
        image_parts.append(
            {
                "type": "image_url",
                "image_url": {"url": f"data:{mime_type};base64,{encoded}"},
            }
        )
        seen_paths.add(relative_path)
    return image_parts, omitted_texts


def _append_omitted_text_to_message(message: str, omitted_texts: list[str]) -> str:
    if not omitted_texts:
        return message
    return "\n\n".join([message, *omitted_texts])


def _has_image_part(content: list[Any]) -> bool:
    return any(
        isinstance(part, dict) and part.get("type") in _IMAGE_PART_TYPES
        for part in content
    )


def _attachment_paths_from_parts(content: list[Any]) -> list[str]:
    paths: list[str] = []
    for part in content:
        if not isinstance(part, dict) or part.get("type") != "text":
            continue
        text = part.get("text")
        if not isinstance(text, str):
            continue
        for match in _IMAGE_ATTACHMENT_RE.finditer(text):
            relative_path = (match.group(2) or match.group(1) or "").strip()
            if relative_path:
                paths.append(relative_path)
    return paths


def _replace_image_parts_with_omitted_text(
    content: list[Any], reason: str
) -> list[Any]:
    paths = _attachment_paths_from_parts(content)
    image_index = 0
    result: list[Any] = []
    for part in content:
        if isinstance(part, dict) and part.get("type") in _IMAGE_PART_TYPES:
            relative_path = (
                paths[image_index] if image_index < len(paths) else "直接上传的图片"
            )
            image_index += 1
            result.append(
                {"type": "text", "text": _image_omitted_text(relative_path, reason)}
            )
            continue
        result.append(part)
    return result


def _inject_image_attachments(
    message: Any,
    session_dir: Path,
    policy: ImageAttachmentPolicy | None = None,
) -> Any:
    policy = policy or ImageAttachmentPolicy()
    if isinstance(message, str):
        image_parts, omitted_texts = _build_image_attachment_parts(
            message,
            session_dir,
            set(),
            policy=policy,
        )
        text = _append_omitted_text_to_message(message, omitted_texts)
        if not image_parts:
            return text
        return [{"type": "text", "text": text}, *image_parts]

    if isinstance(message, list):
        if _has_image_part(message):
            if not policy.supports_image_input:
                return _replace_image_parts_with_omitted_text(
                    message,
                    "当前模型不支持图片输入",
                )
            from ..sessions.image_assets import current_image_store
            store = current_image_store.get()
            return store.externalize(message) if store is not None else message
        seen_paths: set[str] = set()
        image_parts: list[dict[str, Any]] = []
        result_parts: list[Any] = []
        for part in message:
            if not isinstance(part, dict) or part.get("type") != "text":
                result_parts.append(part)
                continue
            text = part.get("text")
            if isinstance(text, str):
                new_image_parts, omitted_texts = _build_image_attachment_parts(
                    text,
                    session_dir,
                    seen_paths,
                    policy=policy,
                )
                image_parts.extend(new_image_parts)
                part = dict(part)
                part["text"] = _append_omitted_text_to_message(text, omitted_texts)
            result_parts.append(part)
        if not image_parts:
            return result_parts
        return [*result_parts, *image_parts]

    return message
