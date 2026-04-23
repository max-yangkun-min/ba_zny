from __future__ import annotations

import io
import mimetypes
import os
from pathlib import Path

from PIL import Image

_MARKDOWN_EXTENSIONS = frozenset({".md", ".markdown"})
_EXCEL_EXTENSIONS = frozenset({".xlsx", ".xls", ".xlsm", ".xlsb"})
_DOC_EXTENSIONS = frozenset({".docx", ".doc"})
_BINARY_ARTIFACT_EXTENSIONS = _EXCEL_EXTENSIONS | _DOC_EXTENSIONS | frozenset({".pdf"})
_IMAGE_MAX_DIMENSION = 1280


def resize_image(
    raw: bytes,
    file_path: str,
) -> tuple[bytes, str, tuple[int, int], tuple[int, int]]:
    """缩放图片使最大边不超过 _IMAGE_MAX_DIMENSION。"""
    img = Image.open(io.BytesIO(raw))
    original_size = img.size
    w, h = original_size

    if w <= _IMAGE_MAX_DIMENSION and h <= _IMAGE_MAX_DIMENSION:
        mime = mimetypes.guess_type(file_path)[0] or "image/png"
        return raw, mime, original_size, original_size

    scale = _IMAGE_MAX_DIMENSION / max(w, h)
    new_w, new_h = round(w * scale), round(h * scale)
    img = img.resize((new_w, new_h), Image.LANCZOS)

    buf = io.BytesIO()
    if img.mode in ("RGBA", "LA", "PA"):
        img.save(buf, format="PNG", optimize=True)
        mime = "image/png"
    else:
        if img.mode != "RGB":
            img = img.convert("RGB")
        img.save(buf, format="JPEG", quality=85)
        mime = "image/jpeg"

    return buf.getvalue(), mime, original_size, (new_w, new_h)


def infer_content_type(file_path: Path) -> str:
    mime_type, _ = mimetypes.guess_type(str(file_path))
    if mime_type:
        return mime_type

    ext = file_path.suffix.lower()
    if ext in _MARKDOWN_EXTENSIONS:
        return "text/markdown"
    if ext == ".pdf":
        return "application/pdf"
    if ext in _DOC_EXTENSIONS:
        return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    if ext in _EXCEL_EXTENSIONS:
        return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    if ext in {".html", ".htm"}:
        return "text/html"
    return "file"


def is_binary_artifact(file_path: Path, content_type: str) -> bool:
    normalized = content_type.strip().lower()
    if normalized.startswith("image/"):
        return True
    if normalized in {
        "application/pdf",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.ms-excel",
        "application/vnd.ms-excel.sheet.macroenabled.12",
        "application/vnd.ms-excel.sheet.binary.macroenabled.12",
    }:
        return True
    return file_path.suffix.lower() in _BINARY_ARTIFACT_EXTENSIONS


def normalize_artifact_path(file_path: Path, cwd: str) -> str:
    workspace_root = Path(os.path.realpath(cwd))
    resolved = Path(os.path.realpath(file_path))
    try:
        return str(resolved.relative_to(workspace_root))
    except ValueError:
        return str(resolved)
