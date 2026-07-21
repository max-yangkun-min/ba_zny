"""Document readers for the Read tool."""

from __future__ import annotations

import base64
import importlib.util
import logging
import sys
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path

import httpx

from ._document_reader_config import get_document_reader_config

logger = logging.getLogger(__name__)

READ_MAX_PDF_PAGES = 20
AUTO_PDF_BATCH_PAGES = 10
SUPPORTED_EXCEL_EXTENSIONS = frozenset({".xlsx", ".xlsm"})


def detect_document_kind(file_path: Path) -> str | None:
    ext = file_path.suffix.lower()
    if ext == ".pdf":
        return "pdf"
    if ext == ".docx":
        return "docx"
    if ext == ".pptx":
        return "pptx"
    if ext in SUPPORTED_EXCEL_EXTENSIONS:
        return "xlsx"
    if ext == ".doc":
        return "doc"
    if ext == ".ppt":
        return "ppt"
    if ext == ".xls":
        return "xls"
    if ext == ".xlsb":
        return "xlsb"
    return None
@lru_cache(maxsize=1)
def _docling_available() -> bool:
    config = get_document_reader_config()
    if config.reader != "docling":
        return False
    if config.docling_url:
        return True
    if not config.docling_path:
        logger.info("docling 不可用：未配置 DOCLING_URL 或 DOCLING_PATH")
        return False
    with _temporary_sys_path(_resolve_docling_import_paths(config.docling_path)):
        available = importlib.util.find_spec("docling") is not None
    if not available:
        logger.info("docling 不可用：DOCLING_PATH=%s 中未找到 docling 模块", config.docling_path)
    return available


def _should_use_docling(kind: str, pages: str | None) -> bool:
    if kind != "pdf":
        return False
    config = get_document_reader_config()
    if config.reader == "light":
        return False
    if not _docling_available():
        return False
    if pages:
        logger.info("PDF 指定了 pages 参数，跳过 docling 使用轻量级读取")
        return False
    return True


def read_document(file_path: Path, *, pages: str | None = None) -> tuple[str, dict[str, str]]:
    kind = detect_document_kind(file_path)
    if kind is None:
        raise ValueError(f"不支持的文档类型: {file_path.suffix}")
    if kind != "pdf":
        raise ValueError("Office 文档应由 Read 工具通过 OfficeCLI 读取。")

    config = get_document_reader_config()
    if config.reader == "light":
        return _read_document_light(file_path, kind=kind, pages=pages)

    if _should_use_docling(kind, pages):
        try:
            return _read_document_heavy(file_path, kind=kind)
        except Exception as exc:
            logger.warning(
                "docling 读取失败，回退到轻量级读取: %s",
                exc,
                exc_info=True,
            )

    return _read_document_light(file_path, kind=kind, pages=pages)


def _read_document_heavy(file_path: Path, *, kind: str) -> tuple[str, dict[str, str]]:
    config = get_document_reader_config()
    if config.docling_url:
        return _read_document_with_docling_service(file_path, kind=kind, base_url=config.docling_url)
    return _read_document_with_local_docling(file_path, kind=kind, import_root=config.docling_path)


def _resolve_docling_import_paths(configured_path: str) -> list[str]:
    if not configured_path:
        return []

    candidate = Path(configured_path).expanduser()
    roots: list[Path] = []
    if candidate.is_file():
        roots.append(candidate.parent)
    else:
        roots.append(candidate)
        roots.extend(candidate.glob("Lib/site-packages"))
        roots.extend(candidate.glob("lib/python*/site-packages"))

    resolved: list[str] = []
    seen: set[str] = set()
    for root in roots:
        value = str(root.resolve())
        if value not in seen:
            resolved.append(value)
            seen.add(value)
    return resolved


@contextmanager
def _temporary_sys_path(entries: list[str]):
    inserted: list[str] = []
    for entry in reversed(entries):
        if not entry or entry in sys.path:
            continue
        sys.path.insert(0, entry)
        inserted.append(entry)
    try:
        yield
    finally:
        for entry in inserted:
            try:
                sys.path.remove(entry)
            except ValueError:
                pass


def _read_document_with_local_docling(
    file_path: Path,
    *,
    kind: str,
    import_root: str,
) -> tuple[str, dict[str, str]]:
    with _temporary_sys_path(_resolve_docling_import_paths(import_root)):
        from docling.document_converter import DocumentConverter

        converter = DocumentConverter()
        result = converter.convert(str(file_path))
        document = result.document

    text = ""
    if hasattr(document, "export_to_markdown"):
        try:
            text = document.export_to_markdown()
        except Exception:
            text = ""
    if not text and hasattr(document, "export_to_text"):
        text = document.export_to_text()
    if not text:
        raise ValueError("docling 未返回可读文本。")

    return text.strip("\n"), {"parser": "docling", "document_kind": kind}


def _read_document_with_docling_service(
    file_path: Path,
    *,
    kind: str,
    base_url: str,
) -> tuple[str, dict[str, str]]:
    payload = {
        "sources": [
            {
                "kind": "file",
                "filename": file_path.name,
                "base64_string": base64.b64encode(file_path.read_bytes()).decode("ascii"),
            }
        ],
        "options": {"to_formats": ["md", "txt"]},
    }
    response = httpx.post(
        f"{base_url.rstrip('/')}/v1/convert/source",
        json=payload,
        timeout=httpx.Timeout(120, connect=10),
    )
    response.raise_for_status()

    body = response.json()
    document = body.get("document")
    if not isinstance(document, dict):
        documents = body.get("documents")
        if isinstance(documents, list) and documents:
            candidate = documents[0]
            document = candidate if isinstance(candidate, dict) else None

    if not isinstance(document, dict):
        raise ValueError("docling 服务未返回文档内容。")

    text = str(
        document.get("md_content")
        or document.get("markdown_content")
        or document.get("text_content")
        or ""
    ).strip()
    if text:
        return text, {"parser": "docling", "document_kind": kind}

    errors = body.get("errors")
    if isinstance(errors, list) and errors:
        detail = "; ".join(str(error) for error in errors[:3])
        raise ValueError(f"docling 服务未返回可读文本。错误: {detail}")
    raise ValueError("docling 服务未返回可读文本。")


def _read_document_light(
    file_path: Path,
    *,
    kind: str,
    pages: str | None,
) -> tuple[str, dict[str, str]]:
    if kind == "pdf":
        return _read_pdf_light(file_path, pages), {"parser": "light", "document_kind": kind}
    raise ValueError(f"Unsupported document type: {kind}")


def _parse_page_range(pages: str, max_pages: int = READ_MAX_PDF_PAGES) -> list[int]:
    indices: list[int] = []
    for part in pages.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            start_s, end_s = part.split("-", 1)
            start = int(start_s.strip())
            end = int(end_s.strip())
            if start <= 0 or end < start:
                raise ValueError("页码范围无效。")
            if end - start + 1 > max_pages:
                raise ValueError(
                    f"页码范围 {start}-{end} 超过单次请求上限 {max_pages} 页。"
                )
            indices.extend(range(start - 1, end))
        else:
            page = int(part)
            if page <= 0:
                raise ValueError("页码必须从 1 开始。")
            indices.append(page - 1)
        if len(indices) > max_pages:
            raise ValueError(f"请求页数超过上限 {max_pages} 页。")
    return indices


def _iter_page_batches(
    page_indices: list[int],
    batch_size: int = AUTO_PDF_BATCH_PAGES,
) -> list[list[int]]:
    if batch_size <= 0:
        return [page_indices]
    return [page_indices[index:index + batch_size] for index in range(0, len(page_indices), batch_size)]


def _read_pdf_light(file_path: Path, pages: str | None) -> str:
    try:
        import pymupdf
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError("读取 PDF 需要 pymupdf，请安装 blade-agent-core[pdf]。") from exc

    try:
        doc = pymupdf.open(str(file_path))
    except Exception as exc:
        raise ValueError(f"无法打开 PDF 文件: {exc}") from exc

    try:
        total_pages = len(doc)
        page_indices = _parse_page_range(pages) if pages else list(range(total_pages))
        batches = _iter_page_batches(page_indices) if not pages else [page_indices]
        parts: list[str] = []

        if not pages and total_pages > AUTO_PDF_BATCH_PAGES:
            logger.info(
                "PDF auto pagination enabled: path=%s total_pages=%s batch_size=%s",
                file_path,
                total_pages,
                AUTO_PDF_BATCH_PAGES,
            )

        for batch in batches:
            if batch:
                logger.debug(
                    "PDF page batch read: path=%s pages=%s-%s",
                    file_path,
                    batch[0] + 1,
                    batch[-1] + 1,
                )
            for index in batch:
                if not 0 <= index < total_pages:
                    continue
                page = doc[index]
                try:
                    text = page.get_text(sort=True)
                except Exception:
                    text = ""
                header = f"--- Page {index + 1} / {total_pages} ---"
                parts.append(f"{header}\n{text}".rstrip())

        if not parts:
            return "(No text extracted from PDF)"
        return "\n\n".join(parts)
    finally:
        doc.close()
