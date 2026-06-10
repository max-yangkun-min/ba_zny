"""llm_fill 回归测试。

直接运行：
    python tests/test_llm_fill.py

覆盖：
- enumerate_template_slots 段落 + 表格空位枚举
- extract_reference_structure 按 section 分组的段落/表格抽取
- _parse_slot_id 段落型 / 表格型解析
- apply_fill_plan 段落 slot 寻址写入
- apply_fill_plan 表格 cell 寻址写入
- apply_fill_plan 失败 slot 进入 failed 列表
"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE.parent))

from llm_fill import (  # noqa: E402
    _parse_slot_id,
    apply_fill_plan,
    enumerate_template_slots,
    extract_reference_structure,
    load_fill_plan,
    make_fill_plan_task,
)


def test_parse_slot_id_paragraph_and_table():
    parsed = _parse_slot_id("p3.r1")
    assert parsed == {"kind": "paragraph", "p": 3, "r": 1}
    parsed = _parse_slot_id("t2.r0.c5")
    assert parsed == {"kind": "table_cell", "t": 2, "r": 0, "c": 5}
    assert _parse_slot_id("") is None
    assert _parse_slot_id("garbage") is None


def test_enumerate_template_slots_paragraph_and_table():
    from docx import Document

    doc = Document()
    # 段落 1：投标人 + 下划线 slot
    p1 = doc.add_paragraph()
    p1.add_run("投标人：")
    p1.add_run("________").underline = True
    # 段落 2：纯文本，无 slot
    doc.add_paragraph("我方已仔细研究了...")
    # 表格：注册地址 → 空 cell
    table = doc.add_table(rows=1, cols=4)
    cells = table.rows[0].cells
    cells[0].text = "注册地址"
    cells[1].text = ""
    cells[2].text = "邮政编码"
    cells[3].text = ""

    slots = enumerate_template_slots(doc)
    slot_ids = [s["slot_id"] for s in slots]
    # 段落 1 有一个 slot
    assert any(s.startswith("p0.r") for s in slot_ids), slot_ids
    # 表格 0 有空 cell
    assert any(s.startswith("t0.r0.c") for s in slot_ids), slot_ids
    # 每个 slot 都有 context
    for s in slots:
        assert s.get("context"), s


def test_enumerate_includes_slot_marker_in_context():
    from docx import Document
    from llm_fill import SLOT_MARK

    doc = Document()
    p = doc.add_paragraph()
    p.add_run("投标人：")
    p.add_run("________").underline = True

    slots = enumerate_template_slots(doc)
    assert slots[0]["context"].count(SLOT_MARK) == 1, slots[0]
    assert "投标人" in slots[0]["context"], slots[0]


def test_extract_reference_structure_groups_by_section():
    from docx import Document

    doc = Document()
    doc.add_paragraph("封面信息")
    doc.add_paragraph("投标人：福建省一米建设发展有限公司")
    doc.add_paragraph("法定代表人资格证明书")  # → section pivot
    doc.add_paragraph("姓名：黄照兵")
    # 表格落在最新 section
    table = doc.add_table(rows=1, cols=2)
    table.rows[0].cells[0].text = "身份证号码"
    table.rows[0].cells[1].text = "340824198603246413"

    structure = extract_reference_structure(doc)
    section_names = [s["name"] for s in structure["sections"]]
    assert "封面" in section_names
    assert "法定代表人资格证明书" in section_names
    # 黄照兵 在 法定代表人资格证明书 section
    legal = [s for s in structure["sections"] if s["name"] == "法定代表人资格证明书"][0]
    assert any("黄照兵" in p for p in legal["paragraphs"])
    assert legal["tables"]
    assert "340824198603246413" in legal["tables"][0]["rows"][0]


def test_apply_fill_plan_paragraph_slot():
    from docx import Document

    doc = Document()
    p = doc.add_paragraph()
    p.add_run("投标人：")
    p.add_run("________").underline = True

    plan = {"entries": [{"slot_id": "p0.r1", "value": "福建省一米建设发展有限公司"}]}
    result = apply_fill_plan(doc, plan)
    assert result["filled_count"] == 1, result
    assert "福建省一米建设发展有限公司" in p.text, p.text


def test_apply_fill_plan_clears_matching_paren_hint_after_value():
    """`____（项目名称）` 写入后应清理括号提示，避免填后扫描误报。"""
    from docx import Document

    doc = Document()
    p = doc.add_paragraph()
    p.add_run("项目名称：")
    p.add_run("________").underline = True
    p.add_run("（项目名称）").underline = True

    plan = {
        "entries": [
            {
                "section": "资格文件",
                "label": "项目名称",
                "value": "2026 年第一批代理金融网改造项目",
            }
        ]
    }
    result = apply_fill_plan(doc, plan)
    assert result["filled_count"] == 1, result
    assert "2026 年第一批代理金融网改造项目" in p.text
    assert "（项目名称）" not in p.text


def test_apply_fill_plan_splits_date_across_year_month_day_slots():
    """日期不能把完整日期塞进第一个横线，留下 `年 月 日` 残缺结构。"""
    from docx import Document

    doc = Document()
    p = doc.add_paragraph()
    p.add_run("日期：")
    p.add_run("____").underline = True
    p.add_run("年")
    p.add_run("  ").underline = True
    p.add_run("月")
    p.add_run("  ").underline = True
    p.add_run("日")

    plan = {
        "entries": [
            {
                "section": "资格文件",
                "label": "日期",
                "value": "2026 年 5 月 26 日",
            }
        ]
    }
    result = apply_fill_plan(doc, plan)
    assert result["filled_count"] == 1, result
    assert p.text == "日期：2026年5月26日"


def test_apply_fill_plan_table_cell_empty():
    from docx import Document

    doc = Document()
    table = doc.add_table(rows=1, cols=2)
    table.rows[0].cells[0].text = "注册地址"
    table.rows[0].cells[1].text = ""

    plan = {"entries": [{"slot_id": "t0.r0.c1", "value": "福建省泉州市惠安县"}]}
    result = apply_fill_plan(doc, plan)
    assert result["filled_count"] == 1, result
    assert table.rows[0].cells[1].text == "福建省泉州市惠安县"


def test_apply_fill_plan_table_cell_with_slot_run():
    from docx import Document

    doc = Document()
    table = doc.add_table(rows=1, cols=2)
    table.rows[0].cells[0].text = "邮政编码"
    table.rows[0].cells[1].text = ""
    table.rows[0].cells[1].paragraphs[0].add_run("____").underline = True

    plan = {"entries": [{"slot_id": "t0.r0.c1", "value": "362100"}]}
    result = apply_fill_plan(doc, plan)
    assert result["filled_count"] == 1, result
    assert "362100" in table.rows[0].cells[1].text, table.rows[0].cells[1].text


def test_apply_fill_plan_invalid_slot_reports_failure():
    from docx import Document

    doc = Document()
    doc.add_paragraph("just text")

    plan = {
        "entries": [
            {"slot_id": "p99.r99", "value": "X"},  # 不存在的段落
            {"slot_id": "t99.r0.c0", "value": "Y"},  # 不存在的表格
            {"slot_id": "garbage", "value": "Z"},  # 解析失败
        ]
    }
    result = apply_fill_plan(doc, plan)
    assert result["filled_count"] == 0, result
    assert result["failed_count"] == 3, result


def test_apply_fill_plan_skips_empty_value():
    from docx import Document

    doc = Document()
    p = doc.add_paragraph()
    p.add_run("投标人：")
    p.add_run("________").underline = True
    plan = {"entries": [{"slot_id": "p0.r1", "value": ""}]}  # 空值
    result = apply_fill_plan(doc, plan)
    assert result["filled_count"] == 0, result


def test_make_fill_plan_task_writes_task_and_prompt():
    from docx import Document

    ws = Path(tempfile.mkdtemp(prefix="llm-fill-test-"))
    template = ws / "tpl.docx"
    template_doc = Document()
    p = template_doc.add_paragraph()
    p.add_run("投标人：")
    p.add_run("________").underline = True
    template_doc.save(str(template))

    ref = ws / "ref.docx"
    ref_doc = Document()
    ref_doc.add_paragraph("投标人：福建省一米建设发展有限公司")
    ref_doc.save(str(ref))

    manifest = make_fill_plan_task(workspace=ws, template_path=template, reference_paths=[ref])
    assert manifest["status"] == "ready", manifest
    assert manifest["template_slot_count"] >= 1
    assert "fork_batch" in manifest
    # task json 落盘且含 template_slots / references
    import json as _json

    task = _json.loads(Path(manifest["task_file"]).read_text(encoding="utf-8"))
    assert task["template_slots"], task
    assert task["references"], task


def test_load_fill_plan_returns_none_when_missing():
    ws = Path(tempfile.mkdtemp(prefix="llm-fill-empty-"))
    assert load_fill_plan(ws) is None


def test_make_fill_plan_task_includes_image_insights():
    """task JSON 应该包含 image_insights 字段；身份证号/营业执照号等只在图片里的字段能传给子智能体。"""
    from docx import Document

    ws = Path(tempfile.mkdtemp(prefix="llm-fill-img-"))
    template = ws / "tpl.docx"
    tpl_doc = Document()
    p = tpl_doc.add_paragraph()
    p.add_run("身份证号：")
    p.add_run("________").underline = True
    tpl_doc.save(str(template))

    # mock 图片识别结果落盘到 workspace/图片识别/*.md
    insights_dir = ws / "图片识别"
    insights_dir.mkdir(parents=True)
    (insights_dir / "图片识别-第01批.md").write_text(
        """# 图片识别结果 - 第 1 批

## 图片 1
- 文件路径: /tmp/法人身份证.jpg
- 文件名: 法人身份证.jpg
- 材料类型: 身份证
- 所属部分: 资格文件其他资料
- 建议附件标题: 法人身份证
- 识别可信度: 高
- 摘要: 黄照兵身份证扫描
- 识别字段:
  - 法定代表人姓名: 黄照兵
  - 法定代表人身份证号: 340824198603246413
- 待确认: 无
""",
        encoding="utf-8",
    )

    manifest = make_fill_plan_task(workspace=ws, template_path=template, reference_paths=[])
    import json as _json

    task = _json.loads(Path(manifest["task_file"]).read_text(encoding="utf-8"))
    assert "image_insights" in task, task
    img = task["image_insights"]
    assert img["records"], img
    # 聚合字段里能找到身份证号
    aggregated = img.get("aggregated_fields", {})
    assert aggregated.get("法定代表人身份证号") == "340824198603246413", aggregated


def main() -> None:
    tests = [
        test_parse_slot_id_paragraph_and_table,
        test_enumerate_template_slots_paragraph_and_table,
        test_enumerate_includes_slot_marker_in_context,
        test_extract_reference_structure_groups_by_section,
        test_apply_fill_plan_paragraph_slot,
        test_apply_fill_plan_clears_matching_paren_hint_after_value,
        test_apply_fill_plan_splits_date_across_year_month_day_slots,
        test_apply_fill_plan_table_cell_empty,
        test_apply_fill_plan_table_cell_with_slot_run,
        test_apply_fill_plan_invalid_slot_reports_failure,
        test_apply_fill_plan_skips_empty_value,
        test_make_fill_plan_task_writes_task_and_prompt,
        test_load_fill_plan_returns_none_when_missing,
        test_make_fill_plan_task_includes_image_insights,
    ]
    for test in tests:
        test()
        print(f"  ok  {test.__name__}")
    print(f"\n通过 {len(tests)} / {len(tests)} 个回归用例。")


if __name__ == "__main__":
    main()
