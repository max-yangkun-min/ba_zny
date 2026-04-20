"""Document readers for the Read tool."""

from __future__ import annotations

import base64
import importlib.util
import logging
import shutil
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path, PurePosixPath
from typing import Any
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile

import httpx

from ._document_reader_config import get_document_reader_config

logger = logging.getLogger(__name__)

READ_MAX_PDF_PAGES = 20
AUTO_PDF_BATCH_PAGES = 10
SUPPORTED_EXCEL_EXTENSIONS = frozenset({".xlsx", ".xlsm"})
LEGACY_WORD_EXTENSIONS = frozenset({".doc"})
LEGACY_EXCEL_EXTENSIONS = frozenset({".xls", ".xlsb"})
LEGACY_DOCUMENT_EXTENSIONS = frozenset({".doc", ".xls", ".xlsb"})

_WORD_NS = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
_WORKBOOK_NS = {"main": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
_REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
_SHEET_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"


def detect_document_kind(file_path: Path) -> str | None:
    ext = file_path.suffix.lower()
    if ext == ".pdf":
        return "pdf"
    if ext == ".docx":
        return "docx"
    if ext in SUPPORTED_EXCEL_EXTENSIONS:
        return "xlsx"
    if ext in LEGACY_WORD_EXTENSIONS:
        return "doc"
    if ext == ".xls":
        return "xls"
    if ext == ".xlsb":
        return "xlsb"
    return None


def is_legacy_document(file_path: Path) -> bool:
    return file_path.suffix.lower() in LEGACY_DOCUMENT_EXTENSIONS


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
    config = get_document_reader_config()
    if config.reader == "light":
        return False
    if not _docling_available():
        return False
    if kind in {"doc", "xls", "xlsb"}:
        return False
    if kind == "pdf" and pages:
        logger.info("PDF 指定了 pages 参数，跳过 docling 使用轻量级读取")
        return False
    return True


def read_document(file_path: Path, *, pages: str | None = None) -> tuple[str, dict[str, str]]:
    kind = detect_document_kind(file_path)
    if kind is None:
        raise ValueError(f"不支持的文档类型: {file_path.suffix}")
    if pages and kind != "pdf":
        raise ValueError("pages 参数仅支持 PDF 文件。")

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
    if kind == "docx":
        return _read_docx_light(file_path), {"parser": "light", "document_kind": kind}
    if kind == "xlsx":
        return _read_xlsx_light(file_path), {"parser": "light", "document_kind": kind}
    if kind == "doc":
        return _read_doc_legacy(file_path), {"parser": "legacy", "document_kind": kind}
    if kind in {"xls", "xlsb"}:
        return _read_excel_legacy(file_path), {"parser": "legacy", "document_kind": kind}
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


def _read_docx_light(file_path: Path) -> str:
    from docx import Document
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    try:
        doc = Document(str(file_path))
    except Exception as exc:
        raise ValueError(f"无法打开 DOCX 文件：{exc}") from exc

    lines: list[str] = []
    for block in doc.iter_inner_content():
        if isinstance(block, Paragraph):
            md_line = _docx_paragraph_to_md(block)
            if md_line is not None:
                lines.append(md_line)
        elif isinstance(block, Table):
            table_md = _docx_table_to_md(block)
            if table_md:
                lines.append(table_md)

    return "\n\n".join(lines) if lines else "（未从 DOCX 中提取到文本）"


_HEADING_LEVEL_MAP: dict[str, int] = {
    f"Heading {i}": i for i in range(1, 7)
}


def _docx_paragraph_to_md(paragraph: Any) -> str | None:
    text = paragraph.text.strip()
    if not text:
        return None

    style_name = paragraph.style.name if paragraph.style else ""

    # 标题
    level = _HEADING_LEVEL_MAP.get(style_name)
    if level:
        return f"{'#' * level} {text}"

    # 列表项：先检查段落内联 numPr，再检查样式名
    is_list = False
    indent_level = 0
    pPr = paragraph._element.pPr
    if pPr is not None:
        num_pr_el = pPr.find(f"{{{_WORD_NS['w']}}}numPr")
        if num_pr_el is not None:
            is_list = True
            ilvl_el = num_pr_el.find(f"{{{_WORD_NS['w']}}}ilvl")
            if ilvl_el is not None:
                indent_level = int(ilvl_el.get(f"{{{_WORD_NS['w']}}}val", "0"))
    if not is_list and style_name.startswith(("List Bullet", "List Number", "List Paragraph")):
        is_list = True
    if is_list:
        indent = "  " * indent_level
        return f"{indent}- {text}"

    return text


def _docx_table_to_md(table: Any) -> str | None:
    rows: list[list[str]] = []
    for row in table.rows:
        cells = [cell.text.strip().replace("\n", " ") for cell in row.cells]
        rows.append(cells)

    if not rows:
        return None

    col_count = max(len(r) for r in rows)
    # 补齐列数
    for row in rows:
        while len(row) < col_count:
            row.append("")

    lines: list[str] = []
    # 首行作为表头
    lines.append("| " + " | ".join(rows[0]) + " |")
    lines.append("| " + " | ".join("---" for _ in range(col_count)) + " |")
    for row in rows[1:]:
        lines.append("| " + " | ".join(row) + " |")

    return "\n".join(lines)


def _read_xlsx_light(file_path: Path) -> str:
    try:
        with ZipFile(file_path) as archive:
            workbook_root = ET.fromstring(archive.read("xl/workbook.xml"))
            relationships = _read_xlsx_relationships(archive)
            shared_strings = _read_shared_strings(archive)
            lines: list[str] = []
            for sheet in workbook_root.findall("main:sheets/main:sheet", _WORKBOOK_NS):
                name = sheet.attrib.get("name", "Sheet")
                rel_id = sheet.attrib.get(f"{{{_REL_NS}}}id", "")
                target = relationships.get(rel_id)
                if not target:
                    continue
                sheet_path = _normalize_xlsx_target(target)
                sheet_lines = _read_xlsx_sheet(archive, sheet_path, shared_strings)
                lines.append(f"--- Sheet: {name} ---")
                if sheet_lines:
                    lines.extend(sheet_lines)
                else:
                    lines.append("(empty sheet)")
    except BadZipFile as exc:
        raise ValueError("XLSX 文件已损坏或不完整。") from exc
    except KeyError as exc:
        raise ValueError(f"XLSX 文件结构不完整: {exc}") from exc

    return "\n".join(lines) if lines else "(No text extracted from XLSX)"


def _read_xlsx_relationships(archive: ZipFile) -> dict[str, str]:
    try:
        root = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
    except KeyError:
        return {}
    relationships: dict[str, str] = {}
    for rel in root.findall(f"{{{_PKG_REL_NS}}}Relationship"):
        rel_id = rel.attrib.get("Id")
        target = rel.attrib.get("Target")
        if rel_id and target:
            relationships[rel_id] = target
    return relationships


def _read_shared_strings(archive: ZipFile) -> list[str]:
    try:
        root = ET.fromstring(archive.read("xl/sharedStrings.xml"))
    except KeyError:
        return []
    strings: list[str] = []
    for item in root.findall(f"{{{_SHEET_NS}}}si"):
        strings.append("".join(text.text or "" for text in item.iterfind(f".//{{{_SHEET_NS}}}t")))
    return strings


def _normalize_xlsx_target(target: str) -> str:
    target_path = PurePosixPath(target)
    if target_path.is_absolute():
        target_path = PurePosixPath(*target_path.parts[1:])
    return str(PurePosixPath("xl") / target_path)


def _read_xlsx_sheet(archive: ZipFile, sheet_path: str, shared_strings: list[str]) -> list[str]:
    root = ET.fromstring(archive.read(sheet_path))
    rows: list[str] = []
    for row in root.findall(f".//{{{_SHEET_NS}}}row"):
        row_index = row.attrib.get("r", str(len(rows) + 1))
        values_by_col: dict[int, str] = {}
        for cell in row.findall(f"{{{_SHEET_NS}}}c"):
            cell_ref = cell.attrib.get("r", "")
            values_by_col[_xlsx_column_index(cell_ref)] = _read_xlsx_cell_value(
                cell,
                shared_strings,
            )
        if not values_by_col:
            continue
        max_col = max(values_by_col)
        values = [values_by_col.get(index, "") for index in range(1, max_col + 1)]
        rows.append(f"row {row_index}: " + " | ".join(values))
    return rows


def _read_xlsx_cell_value(cell: ET.Element, shared_strings: list[str]) -> str:
    cell_type = cell.attrib.get("t", "")
    if cell_type == "inlineStr":
        return "".join(text.text or "" for text in cell.iterfind(f".//{{{_SHEET_NS}}}t"))

    value = cell.find(f"{{{_SHEET_NS}}}v")
    if value is None or value.text is None:
        return ""

    raw = value.text
    if cell_type == "s":
        try:
            return shared_strings[int(raw)]
        except (IndexError, ValueError):
            return raw
    if cell_type == "b":
        return "TRUE" if raw == "1" else "FALSE"
    return raw


def _xlsx_column_index(cell_ref: str) -> int:
    letters = "".join(ch for ch in cell_ref if ch.isalpha()).upper()
    if not letters:
        return 1
    value = 0
    for char in letters:
        value = value * 26 + (ord(char) - ord("A") + 1)
    return value


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _read_excel_legacy(file_path: Path) -> str:
    workbook = _load_calamine_workbook(file_path)
    sheet_names = getattr(workbook, "sheet_names", [])
    if callable(sheet_names):
        sheet_names = sheet_names()

    lines: list[str] = []
    for sheet_name in sheet_names:
        sheet = workbook.get_sheet_by_name(sheet_name)
        if sheet is None:
            continue
        try:
            rows = sheet.to_python(skip_empty_area=False)
        except TypeError:
            rows = sheet.to_python()
        lines.append(f"--- Sheet: {sheet_name} ---")
        sheet_lines = _format_calamine_rows(rows)
        if sheet_lines:
            lines.extend(sheet_lines)
        else:
            lines.append("(empty sheet)")

    return "\n".join(lines) if lines else "(no readable spreadsheet content)"


def _load_calamine_workbook(file_path: Path) -> Any:
    try:
        from python_calamine import CalamineWorkbook
    except ImportError as exc:
        raise RuntimeError(
            "读取旧版 Excel（.xls/.xlsb）需要 python-calamine，请联系管理员安装。"
        ) from exc

    try:
        return CalamineWorkbook.from_path(str(file_path))
    except Exception as exc:
        raise ValueError(f"无法打开 Excel 文件: {exc}") from exc


def _format_calamine_rows(rows: Any) -> list[str]:
    lines: list[str] = []
    for row_index, row in enumerate(rows, start=1):
        if isinstance(row, (str, bytes)) or not isinstance(row, (list, tuple)):
            values = [_stringify_calamine_cell(row)]
        else:
            values = [_stringify_calamine_cell(value) for value in row]
        while values and values[-1] == "":
            values.pop()
        if not values or all(value == "" for value in values):
            continue
        lines.append(f"row {row_index}: " + " | ".join(values))
    return lines


def _stringify_calamine_cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _read_doc_legacy(file_path: Path) -> str:
    errors: list[str] = []
    for reader in (
        _read_doc_with_word_com,
        _read_doc_with_soffice,
        _read_doc_with_antiword,
    ):
        try:
            content = reader(file_path)
        except Exception as exc:
            errors.append(str(exc))
            continue
        text = content.strip()
        if text:
            return text

    logger.warning("读取 .doc 失败，尝试过的方案: %s", "; ".join(errors) if errors else "无")
    raise RuntimeError(
        "暂不支持读取旧版 .doc 文件，请将文件另存为 .docx 格式后重试。"
    )


def _read_doc_with_word_com(file_path: Path) -> str:
    if sys.platform != "win32":
        raise RuntimeError("Word COM is only available on Windows.")

    try:
        import pythoncom
        from win32com.client import DispatchEx
    except ImportError as exc:
        raise RuntimeError("pywin32 is not installed, cannot use Word COM.") from exc

    pythoncom.CoInitialize()
    app = None
    document = None
    try:
        app = DispatchEx("Word.Application")
        app.Visible = False
        app.DisplayAlerts = 0
        document = app.Documents.Open(str(file_path), ReadOnly=True)
        with tempfile.TemporaryDirectory(prefix="blade-doc-") as temp_dir:
            converted = Path(temp_dir) / f"{file_path.stem}.docx"
            document.SaveAs2(str(converted), FileFormat=16)
            document.Close(False)
            document = None
            return _read_docx_light(converted)
    except Exception as exc:
        raise RuntimeError(f"Word COM conversion failed: {exc}") from exc
    finally:
        if document is not None:
            try:
                document.Close(False)
            except Exception:
                pass
        if app is not None:
            try:
                app.Quit()
            except Exception:
                pass
        pythoncom.CoUninitialize()


def _read_doc_with_soffice(file_path: Path) -> str:
    binary = shutil.which("soffice") or shutil.which("libreoffice")
    if not binary:
        raise RuntimeError("LibreOffice soffice was not found.")

    with tempfile.TemporaryDirectory(prefix="blade-doc-") as temp_dir:
        result = subprocess.run(
            [binary, "--headless", "--convert-to", "docx", "--outdir", temp_dir, str(file_path)],
            capture_output=True,
            text=True,
            check=False,
        )
        converted = Path(temp_dir) / f"{file_path.stem}.docx"
        if result.returncode != 0 or not converted.exists():
            stderr = result.stderr.strip() or result.stdout.strip()
            raise RuntimeError(f"soffice conversion failed: {stderr or result.returncode}")
        return _read_docx_light(converted)


def _read_doc_with_antiword(file_path: Path) -> str:
    binary = shutil.which("antiword")
    if not binary:
        raise RuntimeError("antiword was not found.")

    result = subprocess.run(
        [binary, "-m", "UTF-8", str(file_path)],
        capture_output=True,
        check=False,
    )
    stdout = result.stdout.decode("utf-8", errors="ignore").strip()
    if result.returncode != 0 and not stdout:
        stderr = result.stderr.decode("utf-8", errors="ignore").strip()
        raise RuntimeError(f"antiword extraction failed: {stderr or result.returncode}")
    if not stdout:
        raise RuntimeError("antiword produced no readable text.")
    return stdout
