from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.tool_host import _document_readers as readers


def test_read_pdf_light_sorts_text_by_visual_order(tmp_path: Path) -> None:
    pymupdf = pytest.importorskip("pymupdf")

    target = tmp_path / "invoice.pdf"
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((50, 80), "发票号码：", fontname="china-s")
    page.insert_text((50, 110), "开票日期：", fontname="china-s")
    page.insert_text((200, 80), "12345")
    page.insert_text((200, 110), "2026-03-07")
    doc.save(target)
    doc.close()

    output = readers._read_pdf_light(target, pages=None)

    assert output.index("发票号码") < output.index("12345") < output.index("开票日期") < output.index(
        "2026-03-07"
    )
