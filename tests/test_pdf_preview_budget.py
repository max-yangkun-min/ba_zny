from __future__ import annotations

from pathlib import Path

import pymupdf

from blade_agent.host.tool_host._artifact_helpers import (
    _PDF_IMAGE_PREVIEW_MAX_BASE64_BYTES,
    render_pdf_pages_as_data_urls,
)


def test_pdf_image_preview_limits_pages_and_total_base64_size(tmp_path: Path) -> None:
    target = tmp_path / "scan.pdf"
    document = pymupdf.open()
    for index in range(4):
        page = document.new_page(width=1600, height=2200)
        page.insert_text((72, 72), f"scanned page {index + 1}", fontsize=48)
    document.save(target)
    document.close()

    urls, total_pages = render_pdf_pages_as_data_urls(target, pages="1-4")

    assert total_pages == 4
    assert len(urls) == 2
    encoded_size = sum(len(url.rsplit(",", 1)[-1]) for url in urls)
    assert encoded_size <= _PDF_IMAGE_PREVIEW_MAX_BASE64_BYTES
