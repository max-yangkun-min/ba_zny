"""Extracted chat history and attachment helpers."""

from __future__ import annotations

import base64
import mimetypes
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler, emit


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
class ImageAttachmentPolicy:
    supports_image_input: bool = True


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
