"""Image handling for OpenAI-compatible requests.

Two jobs: shrink oversized base64 images to save tokens, and degrade images to
an explicit placeholder when the model cannot accept them — a text-only model
must not make the whole request fail.
"""

from __future__ import annotations

import base64
import io
from typing import Any

from PIL import Image

_IMAGE_MAX_DIMENSION = 1280
_IMAGE_PART_TYPES = frozenset({"image_url", "image"})
_IMAGE_PART_INDICES_FIELD = "_image_part_indices"


def _compress_image_part(part: dict[str, Any]) -> dict[str, Any]:
    """压缩 image_url 中的 base64 图片，缩放到合理尺寸以节省 tokens。"""
    if part.get("type") != "image_url":
        return part
    url = (part.get("image_url") or {}).get("url", "")
    if not url.startswith("data:"):
        return part
    try:
        _, encoded = url.split(",", 1)
        raw = base64.b64decode(encoded)
        img = Image.open(io.BytesIO(raw))
        w, h = img.size
        if w <= _IMAGE_MAX_DIMENSION and h <= _IMAGE_MAX_DIMENSION:
            return part
        scale = _IMAGE_MAX_DIMENSION / max(w, h)
        img = img.resize((round(w * scale), round(h * scale)), Image.LANCZOS)
        buf = io.BytesIO()
        if img.mode in ("RGBA", "LA", "PA"):
            img.save(buf, format="PNG", optimize=True)
            mime_type = "image/png"
        else:
            if img.mode != "RGB":
                img = img.convert("RGB")
            img.save(buf, format="JPEG", quality=85)
            mime_type = "image/jpeg"
        new_encoded = base64.b64encode(buf.getvalue()).decode("ascii")
        return {
            "type": "image_url",
            "image_url": {"url": f"data:{mime_type};base64,{new_encoded}"},
        }
    except Exception:
        return part


def compress_message_images(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """遍历所有消息，压缩其中的 base64 图片。"""
    result: list[dict[str, Any]] = []
    for message in messages:
        content = message.get("content")
        if not isinstance(content, list):
            result.append(message)
            continue
        new_content = [
            _compress_image_part(part) if isinstance(part, dict) else part
            for part in content
        ]
        result.append({**message, "content": new_content})
    return result


def strip_images(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for message in messages:
        content = message.get("content")
        if not isinstance(content, list):
            result.append(message)
            continue
        image_indices = _valid_image_part_indices(message, content)
        if image_indices is None:
            filtered = [
                part
                for part in content
                if not _is_image_part(part)
            ]
        else:
            filtered = [
                part
                for index, part in enumerate(content)
                if index not in image_indices
            ]
        if not filtered:
            result.append(
                {
                    **message,
                    "content": "[image removed: model does not support vision]",
                }
            )
        elif len(filtered) != len(content):
            result.append({**message, "content": [*filtered, {"type": "text", "text": "[image removed: model does not support vision]"}]})
        else:
            result.append(message)
    return result


def _is_image_part(part: Any) -> bool:
    return isinstance(part, dict) and part.get("type") in _IMAGE_PART_TYPES


def _valid_image_part_indices(
    message: dict[str, Any],
    content: list[Any],
) -> set[int] | None:
    raw_indices = message.get(_IMAGE_PART_INDICES_FIELD)
    if not isinstance(raw_indices, list):
        return None

    indices: set[int] = set()
    for item in raw_indices:
        if not isinstance(item, int):
            return None
        if item < 0 or item >= len(content):
            return None
        if not _is_image_part(content[item]):
            return None
        indices.add(item)
    return indices if indices else None


def has_message_images(messages: list[dict[str, Any]]) -> bool:
    return any(
        isinstance(message.get("content"), list)
        and any(_is_image_part(part) for part in message["content"])
        for message in messages
    )
