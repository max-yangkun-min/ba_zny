"""docx_io 投标模板拆分回归测试。

直接运行：
    python tests/test_docx_io.py

覆盖核心修复：拆分起点应是"投 标 文 件"封面，**跳过"第X章 投标文件格式"章节标题/说明页**。
"""

from __future__ import annotations

import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE.parent))

from docx_io import _find_bid_template_start_paragraph  # noqa: E402


def test_start_skips_chapter_title_page():
    """有'第8章 投标文件格式'章节页时，起点应落在后面的'投 标 文 件'封面。"""
    from docx import Document

    d = Document()
    d.add_paragraph("第8章  投标文件格式")
    d.add_paragraph("本章给出投标文件的商务文件与资格文件格式，投标人按格式编制。")
    d.add_paragraph("投 标 文 件")  # 封面标题（带空格）
    d.add_paragraph("投标文件内容：　　　商务文件")

    start = _find_bid_template_start_paragraph(d)
    assert start is not None, "应找到起点"
    # python-docx 每次返回新 proxy，比文本即可
    assert start.text.strip() == "投 标 文 件", f"应从封面开始，实际: {start.text!r}"


def test_fallback_to_chapter_when_no_cover():
    """没有'投 标 文 件'封面时，兜底回退到旧式标记（投标文件格式 / 用于资格文件封面）。"""
    from docx import Document

    d = Document()
    d.add_paragraph("第一章 投标邀请")
    d.add_paragraph("（用于资格文件封面）")
    d.add_paragraph("正文")
    start = _find_bid_template_start_paragraph(d)
    assert start is not None and "用于资格文件封面" in start.text, start.text


def test_chapter_title_alone_not_mistaken_for_cover():
    """'第8章 投标文件格式'去空格是'第8章投标文件格式'，不等于'投标文件'，不应被当封面。"""
    from docx import Document

    d = Document()
    d.add_paragraph("第8章  投标文件格式")
    start = _find_bid_template_start_paragraph(d)
    # 没有真正封面 → 兜底命中"投标文件格式"模式，起点仍是这一段（无更优选择）
    assert start is not None and "投标文件格式" in start.text, start


def main() -> None:
    tests = [
        test_start_skips_chapter_title_page,
        test_fallback_to_chapter_when_no_cover,
        test_chapter_title_alone_not_mistaken_for_cover,
    ]
    for test in tests:
        test()
        print(f"  ok  {test.__name__}")
    print(f"\n通过 {len(tests)} / {len(tests)} 个回归用例。")


if __name__ == "__main__":
    main()
