#!/usr/bin/env python3
"""Blade CLI: 把 PDF / Office(Word/PPT/Excel) / HTML 文件渲染成页面图片。

统一管线：任何输入先变成 PDF，再用 pymupdf 逐页栅格化成 PNG。
- pdf     → 直接 pymupdf
- office  → soffice --headless --convert-to pdf → pymupdf（电子表格自动适应页宽，避免散列）
- html    → chromium page.pdf()（执行 JS + 完整 CSS）→ pymupdf

用法:
    python preview.py --in <文件> --out <输出目录> --kind <pdf|office|html> \
        [--pages "1-3,5"] [--dpi 150] [--max-pages 20]

输出 page-001.png, page-002.png ... 到 <输出目录>，并把一行 JSON 元数据打到 stdout。
之后用 Read 读取这些 PNG 即可让多模态模型“看见”版面。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

DEFAULT_PAGES = 8
_SPREADSHEET_EXTS = {".xlsx", ".xlsm", ".xls", ".xlsb", ".ods", ".csv", ".tsv"}


def _parse_pages(spec, total):
    if total <= 0:
        return []
    if not spec:
        return list(range(min(total, DEFAULT_PAGES)))
    out = []
    for part in spec.split(","):
        token = part.strip()
        if not token:
            continue
        if "-" in token:
            start_s, end_s = token.split("-", 1)
            start, end = int(start_s), int(end_s)
            if start <= 0 or end < start:
                raise ValueError("页码范围无效")
            out.extend(range(start - 1, end))
        else:
            page = int(token)
            if page <= 0:
                raise ValueError("页码必须从 1 开始")
            out.append(page - 1)
    deduped = sorted({i for i in out if 0 <= i < total})
    if not deduped:
        raise ValueError("指定页码超出范围")
    return deduped


def _render_pdf(pdf_path, out_dir, pages_spec, dpi, max_pages):
    import pymupdf

    doc = pymupdf.open(pdf_path)
    try:
        total = len(doc)
        indices = _parse_pages(pages_spec, total)
        truncated = len(indices) > max_pages
        indices = indices[:max_pages]
        zoom = dpi / 72.0
        matrix = pymupdf.Matrix(zoom, zoom)
        files = []
        for ordinal, index in enumerate(indices, start=1):
            pixmap = doc[index].get_pixmap(matrix=matrix, alpha=False)
            name = "page-%03d.png" % ordinal
            pixmap.save(str(Path(out_dir) / name))
            files.append(name)
        return {
            "total_pages": total,
            "rendered": len(files),
            "truncated": truncated,
            "files": files,
        }
    finally:
        doc.close()


def _soffice_convert(src, fmt, outdir):
    proc = subprocess.run(
        ["soffice", "--headless", "--convert-to", fmt, "--outdir", outdir, src],
        capture_output=True,
        text=True,
        timeout=180,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            "soffice 转换失败: " + (proc.stderr or proc.stdout or "")[:500]
        )


def _fit_spreadsheet(src, work):
    """电子表格转 PDF 前强制“适应一页宽 + 横向”，否则列多时会被横向拆到多页、
    表头重复、后续页只剩溢出的列。fitToWidth=1 + fitToHeight=0 = 所有列压进一页宽，
    行多则向下分页。任何错误都回退到原文件。"""
    ext = Path(src).suffix.lower()
    if ext not in _SPREADSHEET_EXTS:
        return src
    xlsx = src
    if ext != ".xlsx":  # openpyxl 只能编辑 xlsx，先把 xls/xlsb/ods/csv/xlsm 统一转 xlsx
        norm = Path(work) / "norm"
        norm.mkdir(exist_ok=True)
        try:
            _soffice_convert(src, "xlsx", str(norm))
            found = sorted(norm.glob("*.xlsx"))
        except Exception:
            found = []
        if not found:
            return src
        xlsx = str(found[0])
    try:
        import openpyxl
        from openpyxl.worksheet.properties import PageSetupProperties

        wb = openpyxl.load_workbook(xlsx)
        for ws in wb.worksheets:
            ws.page_setup.orientation = "landscape"
            ws.page_setup.fitToWidth = 1
            ws.page_setup.fitToHeight = 0
            ws.sheet_properties.pageSetUpPr = PageSetupProperties(fitToPage=True)
        fitted = Path(work) / "fitted.xlsx"
        wb.save(str(fitted))
        return str(fitted)
    except Exception:
        return xlsx


def _office_to_pdf(src, work):
    src = _fit_spreadsheet(src, work)
    pdf_dir = Path(work) / "pdf"
    pdf_dir.mkdir(exist_ok=True)
    _soffice_convert(src, "pdf", str(pdf_dir))
    pdfs = sorted(pdf_dir.glob("*.pdf"))
    if not pdfs:
        raise RuntimeError("soffice 未产出 PDF")
    return str(pdfs[0])


def _html_to_pdf(url, out_pdf):
    from playwright.sync_api import sync_playwright

    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--no-sandbox", "--disable-dev-shm-usage"])
        try:
            page = browser.new_page()
            page.goto(url, wait_until="networkidle", timeout=60000)
            page.pdf(
                path=out_pdf,
                format="A4",
                print_background=True,
                margin={
                    "top": "12mm",
                    "bottom": "12mm",
                    "left": "10mm",
                    "right": "10mm",
                },
            )
        finally:
            browser.close()


def _source_pdf(kind, args, work):
    if kind == "pdf":
        return args.inp
    if kind == "office":
        return _office_to_pdf(args.inp, work)
    if kind == "html":
        out_pdf = str(Path(work) / "page.pdf")
        _html_to_pdf("file://" + os.path.abspath(args.inp), out_pdf)
        return out_pdf
    raise ValueError("不支持的类型: " + str(kind) + "（仅支持 pdf / office / html）")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--in", dest="inp", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--kind", required=True, choices=["pdf", "office", "html"])
    parser.add_argument("--pages", default="")
    parser.add_argument("--dpi", type=int, default=150)
    parser.add_argument("--max-pages", dest="max_pages", type=int, default=20)
    args = parser.parse_args()

    os.makedirs(args.out, exist_ok=True)
    work = tempfile.mkdtemp(prefix="pv_")
    try:
        pdf = _source_pdf(args.kind, args, work)
        meta = _render_pdf(pdf, args.out, args.pages, args.dpi, args.max_pages)
        meta["kind"] = args.kind
        print(json.dumps(meta, ensure_ascii=False))
    except Exception as exc:  # noqa: BLE001 - report to caller as JSON
        print(json.dumps({"error": str(exc)}, ensure_ascii=False))
        sys.exit(1)
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
