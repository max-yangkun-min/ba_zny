"""图片插入（智能体决定位置）回归测试。

直接运行：
    python tests/test_image_layout.py

覆盖核心行为：
- enumerate_image_anchors 枚举正文章节锚点，**排除目录页条目**（修复"插进目录"bug）
- extract_image_plan 从 fill_plan.json 容错解析 image_plan
- apply_image_plan 按锚点 id 把图片独立成段插入；plan 未覆盖的兜底追加到文末
"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE.parent))

from image_layout import apply_image_plan  # noqa: E402
from llm_fill import enumerate_image_anchors, extract_image_plan  # noqa: E402


def _make_pngs(names: list[str]) -> list[Path]:
    from PIL import Image

    tmp = Path(tempfile.mkdtemp(prefix="img-layout-"))
    out = []
    for n in names:
        p = tmp / n
        Image.new("RGB", (48, 32), (210, 210, 210)).save(p)
        out.append(p)
    return out


def _doc_with_toc_and_body():
    from docx import Document

    d = Document()
    # 目录页：含"目录"标题 + 条目"三、其他资料"（不能被当成锚点）
    d.add_paragraph("目    录")
    d.add_paragraph("一、投标函")
    d.add_paragraph("三、其他资料")
    d.add_page_break()
    # 正文章节
    d.add_paragraph("一、投标人基本情况表").runs[0].bold = True
    d.add_paragraph("我方已研究招标文件全部内容。")
    d.add_paragraph("六、其他资料").runs[0].bold = True
    d.add_paragraph("说明：附营业执照、资质证书等复印件。")
    return d


def test_enumerate_anchors_excludes_toc_entries():
    d = _doc_with_toc_and_body()
    anchors = enumerate_image_anchors(d)
    texts = [a["text"] for a in anchors]
    # 目录页的"三、其他资料"不应出现（这是之前把图插进目录的根因）
    assert "三、其他资料" not in texts, texts
    # 正文章节应出现
    assert "六、其他资料" in texts, texts
    assert "一、投标人基本情况表" in texts, texts
    # anchor_id 形如 a{index}
    assert all(a["anchor_id"].startswith("a") for a in anchors), anchors


def test_extract_image_plan_tolerant():
    # 标准
    assert extract_image_plan({"image_plan": [{"filename": "x.png", "after_anchor_id": "a6"}]}) == [
        {"filename": "x.png", "after_anchor_id": "a6"}
    ]
    # 别名 key
    got = extract_image_plan({"images": [{"file": "y.png", "anchor": "a3"}]})
    assert got == [{"filename": "y.png", "after_anchor_id": "a3"}], got
    # 无图片计划
    assert extract_image_plan({"entries": []}) == []


def test_apply_image_plan_inserts_at_chosen_anchor():
    from docx.shared import Cm

    d = _doc_with_toc_and_body()
    anchors = enumerate_image_anchors(d)
    other = [a for a in anchors if a["text"] == "六、其他资料"][0]
    imgs = _make_pngs(["营业执照.png", "安全生产许可证.png"])
    plan = [
        {"filename": "营业执照.png", "after_anchor_id": other["anchor_id"]},
        {"filename": "安全生产许可证.png", "after_anchor_id": other["anchor_id"]},
    ]
    ins, titles, sections, uncertain = apply_image_plan(d, plan, imgs, width=Cm(10))
    assert ins == 2 and not uncertain, (ins, uncertain)
    # 两张图都标 llm_anchor（按锚点插入，不是兜底）
    assert all(v == "llm_anchor" for v in sections.values()), sections


def test_unplaced_images_appended_to_appendix_with_numbering():
    """默认（image_plan 空）：图片统一追加到"其他资料"分区之后，按 附件一、附件二 顺延编号。"""
    from docx.shared import Cm

    d = _doc_with_toc_and_body()  # 含正文 "六、其他资料" + 说明段
    imgs = _make_pngs(["营业执照.png", "安全生产许可证.png"])
    ins, titles, sections, uncertain = apply_image_plan(d, [], imgs, width=Cm(10))
    assert ins == 2 and not uncertain, (ins, uncertain)
    # 顺延编号
    assert any(t.startswith("附件一：") for t in titles), titles
    assert any(t.startswith("附件二：") for t in titles), titles
    # 追加位置在正文"六、其他资料"之后（不在目录页）
    texts = [p.text for p in d.paragraphs]
    other_idx = next(i for i, t in enumerate(texts) if t.strip() == "六、其他资料")
    att_idx = next(i for i, t in enumerate(texts) if t.startswith("附件一："))
    assert att_idx > other_idx, (other_idx, att_idx)
    assert all(v == "appended" for v in sections.values()), sections


def test_appendix_fallback_to_doc_end_when_no_section():
    """模板没有"其他资料/附件"分区时，退化为文末新建分区追加。"""
    from docx import Document
    from docx.shared import Cm

    d = Document()
    d.add_paragraph("一、投标函").runs[0].bold = True
    d.add_paragraph("正文若干")
    imgs = _make_pngs(["营业执照.png"])
    ins, titles, sections, uncertain = apply_image_plan(d, [], imgs, width=Cm(10))
    assert ins == 1 and not uncertain, (ins, uncertain)
    texts = [p.text for p in d.paragraphs]
    assert any("其他资料（附件）" in t for t in texts), texts
    assert any(t.startswith("附件一：") for t in titles), titles


def main() -> None:
    tests = [
        test_enumerate_anchors_excludes_toc_entries,
        test_extract_image_plan_tolerant,
        test_apply_image_plan_inserts_at_chosen_anchor,
        test_unplaced_images_appended_to_appendix_with_numbering,
        test_appendix_fallback_to_doc_end_when_no_section,
    ]
    for test in tests:
        test()
        print(f"  ok  {test.__name__}")
    print(f"\n通过 {len(tests)} / {len(tests)} 个回归用例。")


if __name__ == "__main__":
    main()
