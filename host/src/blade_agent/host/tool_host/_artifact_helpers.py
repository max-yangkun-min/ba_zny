from __future__ import annotations

import base64
import io
import mimetypes
import os
from pathlib import Path

from PIL import Image

_MARKDOWN_EXTENSIONS = frozenset({".md", ".markdown"})
_EXCEL_EXTENSIONS = frozenset({".xlsx", ".xls", ".xlsm", ".xlsb"})
_DOC_EXTENSIONS = frozenset({".docx", ".doc"})
_PRESENTATION_EXTENSIONS = frozenset({".pptx", ".ppt", ".pptm"})
_BINARY_ARTIFACT_EXTENSIONS = _EXCEL_EXTENSIONS | _DOC_EXTENSIONS | _PRESENTATION_EXTENSIONS | frozenset({".pdf"})
_IMAGE_MAX_DIMENSION = 1280
_PDF_IMAGE_PREVIEW_MAX_PAGES = 2
_PDF_IMAGE_PREVIEW_MAX_BASE64_BYTES = 384 * 1024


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
    img = img.resize((new_w, new_h), Image.Resampling.LANCZOS)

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
    if file_path.suffix.lower() == ".pptm":
        return "application/vnd.ms-powerpoint.presentation.macroenabled.12"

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
    if ext == ".pptx":
        return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    if ext == ".ppt":
        return "application/vnd.ms-powerpoint"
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
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "application/vnd.ms-powerpoint",
        "application/vnd.ms-powerpoint.presentation.macroenabled.12",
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


def _parse_pdf_page_indices(pages: str | None, *, total_pages: int) -> list[int]:
    if total_pages <= 0:
        return []
    if not pages:
        return list(range(total_pages))

    indices: list[int] = []
    for part in pages.split(","):
        token = part.strip()
        if not token:
            continue
        if "-" in token:
            start_s, end_s = token.split("-", 1)
            start = int(start_s.strip())
            end = int(end_s.strip())
            if start <= 0 or end < start:
                raise ValueError("PDF 页码范围无效。")
            indices.extend(range(start - 1, end))
        else:
            page = int(token)
            if page <= 0:
                raise ValueError("PDF 页码必须从 1 开始。")
            indices.append(page - 1)

    deduped = sorted({index for index in indices if 0 <= index < total_pages})
    if not deduped:
        raise ValueError("指定的 PDF 页码超出范围。")
    return deduped


def render_pdf_pages_as_data_urls(
    file_path: Path,
    *,
    pages: str | None,
) -> tuple[list[str], int]:
    try:
        import pymupdf
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError("读取 PDF 图片预览需要 pymupdf，请安装 blade-agent-core[pdf]。") from exc

    try:
        doc = pymupdf.open(str(file_path))
    except Exception as exc:
        raise ValueError(f"无法打开 PDF 文件: {exc}") from exc

    try:
        total_pages = len(doc)
        page_indices = _parse_pdf_page_indices(pages, total_pages=total_pages)
        page_indices = page_indices[:_PDF_IMAGE_PREVIEW_MAX_PAGES]
        urls: list[str] = []
        remaining_budget = _PDF_IMAGE_PREVIEW_MAX_BASE64_BYTES
        for position, index in enumerate(page_indices):
            page = doc[index]
            pix = page.get_pixmap(alpha=False)
            png_bytes = pix.tobytes("png")
            remaining_pages = len(page_indices) - position
            page_budget = remaining_budget // max(remaining_pages, 1)
            encoded = _encode_pdf_page_preview(png_bytes, page_budget)
            if encoded is None:
                break
            urls.append(f"data:image/jpeg;base64,{encoded}")
            remaining_budget -= len(encoded)
        return urls, total_pages
    finally:
        doc.close()


def _encode_pdf_page_preview(raw: bytes, base64_budget: int) -> str | None:
    image = Image.open(io.BytesIO(raw)).convert("RGB")
    for dimension in (1280, 1024, 800, 640, 480):
        candidate = image.copy()
        candidate.thumbnail((dimension, dimension), Image.Resampling.LANCZOS)
        for quality in (80, 70, 60, 50, 40):
            buffer = io.BytesIO()
            candidate.save(buffer, format="JPEG", quality=quality, optimize=True)
            encoded = base64.b64encode(buffer.getvalue()).decode("ascii")
            if len(encoded) <= base64_budget:
                return encoded
    return None
