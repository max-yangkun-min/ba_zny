"""docx 文档相关的低层操作。

合并三类职责：
- doc → docx 转换（Word for Windows on WSL / LibreOffice 兜底）
- 读取 docx 文本（用于摘要与字段抽取）
- python-docx 段落/run 操作原语（被 template_fill / image_layout 复用）
- 招标文件中"投标文件模板"区段的自动拆分
"""

from __future__ import annotations

import shutil
import subprocess
import tempfile
from copy import deepcopy
from pathlib import Path
from typing import Any

from paths_io import _write_json

EXTRACTED_TEMPLATE_NAME = "招标文件自动拆分投标文件模板.docx"


# --------------------------------------------------------------------------- #
# doc → docx 转换
# --------------------------------------------------------------------------- #
def _to_windows_path(path: Path) -> str:
    result = subprocess.run(
        ["wslpath", "-w", str(path)],
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout.strip()


def _find_command(name: str, extra_candidates: tuple[str, ...] = ()) -> str | None:
    found = shutil.which(name)
    if found:
        return found
    for candidate in extra_candidates:
        if Path(candidate).exists():
            return candidate
    return None


def _convert_doc_to_docx(src: Path, output_dir: Path) -> Path | None:
    """Use local Windows Word from WSL when available to preserve template formatting."""
    src = src.resolve()
    output_dir = output_dir.resolve()
    if src.suffix.lower() != ".doc":
        return None

    output_dir.mkdir(parents=True, exist_ok=True)
    dst = output_dir / f"{src.stem}-转换.docx"
    if dst.exists() and dst.stat().st_size > 0:
        return dst

    powershell = _find_command(
        "powershell.exe",
        ("/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",),
    )
    if powershell is not None and shutil.which("wslpath") is not None:
        converted = _convert_doc_with_word(src, dst, powershell)
        if converted is not None:
            return converted

    return _convert_doc_with_libreoffice(src, output_dir)


def _convert_doc_with_word(src: Path, dst: Path, powershell: str) -> Path | None:
    script = """
param([string]$src, [string]$out)
$ErrorActionPreference = "Stop"
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
  $doc = $word.Documents.Open($src, $false, $true)
  $doc.SaveAs2($out, 16)
  $doc.Close($false)
} finally {
  $word.Quit()
}
"""
    with tempfile.NamedTemporaryFile("w", suffix=".ps1", encoding="utf-8", delete=False) as file:
        file.write(script)
        script_path = Path(file.name)
    try:
        subprocess.run(
            [
                powershell,
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                _to_windows_path(script_path),
                _to_windows_path(src),
                _to_windows_path(dst),
            ],
            check=True,
            capture_output=True,
            timeout=120,
        )
    except Exception:
        return None
    finally:
        script_path.unlink(missing_ok=True)
    return dst if dst.exists() and dst.stat().st_size > 0 else None


def _convert_doc_with_libreoffice(src: Path, output_dir: Path) -> Path | None:
    soffice = _find_command("libreoffice") or _find_command("soffice")
    if soffice is None:
        return None
    try:
        subprocess.run(
            [
                soffice,
                "--headless",
                "--convert-to",
                "docx",
                "--outdir",
                str(output_dir),
                str(src),
            ],
            check=True,
            capture_output=True,
            text=True,
            errors="ignore",
            timeout=120,
        )
    except Exception:
        return None
    converted = output_dir / f"{src.stem}.docx"
    if not converted.exists() or converted.stat().st_size == 0:
        return None
    target = output_dir / f"{src.stem}-转换.docx"
    if converted != target:
        converted.replace(target)
    return target


# --------------------------------------------------------------------------- #
# docx 文本读取
# --------------------------------------------------------------------------- #
def _read_docx_text(path: Path, *, max_chars: int = 20000) -> str:
    try:
        from docx import Document
    except ImportError:
        return "未安装 python-docx，无法提取 Word 文本。"
    try:
        doc = Document(str(path))
    except Exception as exc:  # pragma: no cover - depends on user files
        return f"无法读取 Word 文档：{exc}"
    parts: list[str] = []
    for paragraph in doc.paragraphs:
        text = paragraph.text.strip()
        if text:
            parts.append(text)
    for table in doc.tables:
        for row in table.rows:
            cells = [cell.text.strip() for cell in row.cells if cell.text.strip()]
            if cells:
                parts.append(" | ".join(cells))
    text = "\n".join(parts)
    return text[:max_chars]


def _read_document_preview(path: Path, *, max_chars: int = 20000) -> str:
    if path.suffix.lower() == ".docx":
        return _read_docx_text(path, max_chars=max_chars)
    if path.suffix.lower() == ".doc":
        return "该模板是 .doc 格式，生成投标文件时将优先尝试用本机 Word 转换为 .docx 后填写。"
    return f"已收集文件：{path.name}。请使用文件读取工具继续解析全文。"


# --------------------------------------------------------------------------- #
# 招标文件 → 投标文件模板拆分
# --------------------------------------------------------------------------- #
def _extract_bid_template_from_tender(tender_path: Path, output_dir: Path) -> tuple[Path, dict[str, Any]]:
    """Split the bid document template section from the tender document itself."""
    if tender_path.suffix.lower() != ".docx":
        raise ValueError("自动拆分投标文件模板需要 .docx 格式招标文件。")
    try:
        from docx import Document
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError("自动拆分投标文件模板需要 python-docx。") from exc

    output_dir.mkdir(parents=True, exist_ok=True)
    template_path = output_dir / EXTRACTED_TEMPLATE_NAME
    shutil.copy2(tender_path, template_path)
    doc = Document(str(template_path))
    start_paragraph = _find_bid_template_start_paragraph(doc)
    if start_paragraph is None:
        raise ValueError("未在招标文件中找到“投标文件格式”或投标文件封面，无法自动拆分模板。")

    body = doc._element.body
    start_element = start_paragraph._element
    for child in list(body):
        if child is start_element:
            break
        body.remove(child)
    doc.save(str(template_path))

    report = {
        "source_tender": str(tender_path),
        "template_file": str(template_path),
        "start_text": start_paragraph.text.strip(),
        "mode": "从招标文件自动拆分",
    }
    _write_json(output_dir / "投标文件模板拆分报告.json", report)
    return template_path, report


def _find_bid_template_start_paragraph(doc: Any) -> Any | None:
    # 优先：投标文件封面标题"投 标 文 件"（去空格后恰为"投标文件"）。
    # 这样会从第一份投标文件封面起拆，**跳过"第X章 投标文件格式"章节标题/说明页**——
    # 那是招标文件的章节包装，不属于投标人要填写的模板本身。
    for paragraph in doc.paragraphs:
        if "".join(paragraph.text.split()) == "投标文件":
            return paragraph
    # 兜底：显式封面标记 / 章节标题（老式招标文件用）
    start_patterns = (
        "（用于资格文件封面）",
        "(用于资格文件封面)",
        "（用于商务文件封面）",
        "(用于商务文件封面)",
        "投标文件格式",
    )
    for pattern in start_patterns:
        for paragraph in doc.paragraphs:
            if pattern in " ".join(paragraph.text.split()):
                return paragraph
    return None


# --------------------------------------------------------------------------- #
# python-docx 段落/run 原语 —— template_fill 与 image_layout 共享
# --------------------------------------------------------------------------- #
def _run_is_field_slot(run: Any) -> bool:
    text = run.text or ""
    return bool(run.underline) or bool(text) and set(text) <= {"_", "＿", " "}


def _paragraph_has_field_slot(paragraph: Any) -> bool:
    return any(_run_is_field_slot(run) for run in paragraph.runs)


def _replace_in_paragraphs(paragraphs: Any, replacements: dict[str, str]) -> int:
    count = 0
    for paragraph in paragraphs:
        changed = False
        for run in paragraph.runs:
            if not _run_is_field_slot(run):
                continue
            updated = run.text
            for old, new in replacements.items():
                if old and old in updated:
                    updated = updated.replace(old, new)
            if updated != run.text:
                run.text = updated
                if run.underline is not False:
                    run.underline = True
                changed = True
        if changed:
            count += 1
    return count


def _replace_in_tables(tables: Any, replacements: dict[str, str]) -> int:
    count = 0
    for table in tables:
        for row in table.rows:
            for cell in row.cells:
                count += _replace_in_paragraphs(cell.paragraphs, replacements)
    return count


def _copy_paragraph_format(source: Any, target: Any) -> None:
    if source._p.pPr is not None:
        target._p.get_or_add_pPr().clear()
        target._p.get_or_add_pPr().extend(deepcopy(source._p.pPr).getchildren())
    target.style = source.style
    target.alignment = source.alignment


def _best_format_run(paragraph: Any) -> Any | None:
    for run in paragraph.runs:
        if run.text.strip() and run.font.size is not None:
            return run
    for run in paragraph.runs:
        if run.text and run.font.size is not None:
            return run
    for run in paragraph.runs:
        if run.text.strip() and run._element.rPr is not None:
            return run
    for run in paragraph.runs:
        if run.text:
            return run
    return paragraph.runs[0] if paragraph.runs else None


def _copy_run_format(source: Any | None, target: Any) -> None:
    if source is not None and source._element.rPr is not None:
        target._element.get_or_add_rPr().clear()
        target._element.get_or_add_rPr().extend(deepcopy(source._element.rPr).getchildren())


def _set_paragraph_text(paragraph: Any, text: str) -> None:
    source_run = _best_format_run(paragraph)
    for run in paragraph.runs:
        run.text = ""
    if paragraph.runs:
        target_run = paragraph.runs[0]
    else:
        target_run = paragraph.add_run()
    _copy_run_format(source_run, target_run)
    target_run.text = text


def _template_body_paragraph(doc: Any) -> Any | None:
    for paragraph in doc.paragraphs:
        text = paragraph.text.strip()
        if "我方已仔细研究了" in text or text.startswith("说明：其他资料包括"):
            return paragraph
    for paragraph in doc.paragraphs:
        if paragraph.text.strip():
            return paragraph
    return None


def _insert_like_paragraph_after(after: Any, text: str, like: Any | None = None) -> Any:
    new_paragraph = after._parent.add_paragraph()
    if like is not None:
        _copy_paragraph_format(like, new_paragraph)
    run = new_paragraph.add_run(text)
    _copy_run_format(_best_format_run(like) if like is not None else None, run)
    after._p.addnext(new_paragraph._p)
    return new_paragraph


def _insert_picture_after(
    after: Any,
    image: Path,
    *,
    width: Any,
    like: Any | None = None,
) -> Any:
    paragraph = after._parent.add_paragraph()
    if like is not None:
        _copy_paragraph_format(like, paragraph)
    run = paragraph.add_run()
    run.add_picture(str(image), width=width)
    after._p.addnext(paragraph._p)
    return paragraph


