"""template_manifest 回归测试。

直接运行：
    python tests/test_template_manifest.py

覆盖：
- _canonical_field_for_label 对常见模板标签的归一化
- _looks_like_business_label 过滤掉指令性文字
- scan_unfilled_placeholders 填后扫描：带 label 的空位上报、签字位不报、按字段去重
- _looks_like_hint_placeholder 区分字段提示与盖章/签字指令
"""

from __future__ import annotations

import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE.parent))

from template_manifest import (  # noqa: E402
    _canonical_field_for_label,
    _looks_like_business_label,
    _looks_like_hint_placeholder,
    scan_unfilled_placeholders,
)


def test_canonical_field_for_common_labels():
    cases = {
        "招标项目名称": "招标项目名称",
        "项目名称": "招标项目名称",
        "招标项目编号": "招标项目编号",
        "招标人名称": "招标人名称",
        "投标人名称": "投标人名称",
        "单位名称": "投标人名称",
        "项目负责人": "项目负责人姓名",
        "项目负责人姓名": "项目负责人姓名",
        "建造师注册编号": "项目负责人注册编号",
        "建造师专业": "建造师专业",
        "工期日历天": "工期日历天",
        "工期": "工期日历天",
        "质量标准": "质量标准",
        "投标保证金": "投标保证金数字",
        "投标保证金金额大写": "投标保证金大写",
        "投标报价": "投标报价",
        "投标报价大写": "投标报价大写",
        "投标日期": "投标日期",
        "注册地址": "地址",
        "联系地址": "地址",
        "邮政编码": "邮政编码",
        "邮编": "邮政编码",
        "传真": "传真",
        "手机": "手机号码",
        "联系电话": "手机号码",
        "法定代表人": "法定代表人姓名",
        "法定代表人身份证号": "法定代表人身份证号",
        "委托代理人身份证号": "委托代理人身份证号",
        "统一社会信用代码": "统一社会信用代码",
        "建筑业企业资质证书编号": "建筑业企业资质证书编号",
        "安全生产许可证编号": "安全生产许可证编号",
    }
    for label, expected in cases.items():
        actual = _canonical_field_for_label(label)
        assert actual == expected, f"{label!r} → 期望 {expected!r}，实际 {actual!r}"


def test_canonical_field_for_unknown_label_returns_empty():
    for label in ["以下", "请填写", "粘贴", "项目奖项情况"]:
        canonical = _canonical_field_for_label(label)
        # 前三个是停用词，第四个是合理业务字段但 canonical 映射不存在
        if label == "项目奖项情况":
            assert canonical == "", f"{label!r} 应返回空 canonical"


def test_looks_like_business_label_rules():
    assert _looks_like_business_label("注册地址")
    assert _looks_like_business_label("项目奖项")
    assert _looks_like_business_label("开户银行名称")
    # 太长
    too_long = "这是一段非常非常非常非常长的不可能是业务字段标签的句子已经超过三十一个中文字符"
    assert len(too_long) > 30
    assert not _looks_like_business_label(too_long)
    # 含停用词
    assert not _looks_like_business_label("以下表格")
    assert not _looks_like_business_label("请填写")
    # 含大量英文字母
    assert not _looks_like_business_label("AAAAA")
    # 含括号
    assert not _looks_like_business_label("地址（必填）")


def test_scan_unfilled_reports_label_slots_and_skips_anonymous_signature_slots():
    """填后扫描：带 label 的空位上报，纯下划线签字位不上报。"""
    from docx import Document

    doc = Document()
    # 段落 1：`投标人：____`，未填 → 应上报
    p1 = doc.add_paragraph()
    p1.add_run("投标人：")
    p1.add_run("________").underline = True
    # 段落 2：`项目名称：福建省一米建设...` —— 已填，run.text 是真值，不上报
    p2 = doc.add_paragraph()
    p2.add_run("项目名称：")
    filled_run = p2.add_run("福建省一米建设发展有限公司XX项目")
    filled_run.underline = True
    # 段落 3：纯下划线（签字位），无 label → 不上报
    p3 = doc.add_paragraph()
    p3.add_run("____________").underline = True
    # 表格：注册地址 → 空 / 邮政编码 → 已填
    table = doc.add_table(rows=1, cols=4)
    cells = table.rows[0].cells
    cells[0].text = "注册地址"
    cells[1].text = ""
    cells[2].text = "邮政编码"
    cells[3].text = "362100"
    # 给注册地址旁边那一格留一个下划线 run，模拟未填
    cells[1].paragraphs[0].add_run("____").underline = True

    remaining = scan_unfilled_placeholders(doc)
    canonical = {item["canonical_field"] for item in remaining}
    assert "投标人名称" in canonical, remaining
    assert "地址" in canonical, remaining
    # 已填字段不上报
    assert "招标项目名称" not in canonical, remaining
    assert "邮政编码" not in canonical, remaining
    # 签字位不上报
    for item in remaining:
        assert item["canonical_field"], item  # 必须有 canonical_field


def test_scan_unfilled_dedups_by_canonical_field():
    """同一字段在多个地方都空着只问一次。"""
    from docx import Document

    doc = Document()
    for _ in range(3):
        p = doc.add_paragraph()
        p.add_run("投标人：")
        p.add_run("________").underline = True
    remaining = scan_unfilled_placeholders(doc)
    bidders = [r for r in remaining if r["canonical_field"] == "投标人名称"]
    assert len(bidders) == 1, remaining


def test_hint_placeholder_detection():
    # 字段提示型 → 应识别为 hint
    is_hint, hint, _canonical = _looks_like_hint_placeholder("（姓名）")
    assert is_hint and hint == "姓名", (is_hint, hint)  # "姓名" 单字段歧义大，canonical 留空
    is_hint, _, canonical = _looks_like_hint_placeholder("（招标项目名称）")
    assert is_hint and canonical == "招标项目名称"
    is_hint, _, canonical = _looks_like_hint_placeholder("(投标人名称)")  # 半角括号
    assert is_hint and canonical == "投标人名称"
    # 指令型 → 不是 hint
    for instr in ("（盖单位公章）", "(盖章)", "（签字）", "（盖章或签字）", "（复印件）"):
        is_hint, _, _ = _looks_like_hint_placeholder(instr)
        assert not is_hint, f"{instr!r} 不应被识为字段提示"
    # 普通文本 → 不是
    is_hint, _, _ = _looks_like_hint_placeholder("福建省一米建设发展有限公司")
    assert not is_hint


def test_scan_unfilled_recognizes_hint_run_as_unfilled():
    """下划线 run 写着 `（姓名）` 时应当算未填，并能从提示文字反推 canonical。"""
    from docx import Document

    doc = Document()
    # 段落：仅含一个下划线 run，内容是 `（招标项目名称）` 提示
    p = doc.add_paragraph()
    hint_run = p.add_run("（招标项目名称）")
    hint_run.underline = True
    remaining = scan_unfilled_placeholders(doc)
    canonical_fields = {item["canonical_field"] for item in remaining}
    assert "招标项目名称" in canonical_fields, remaining


def test_scan_unfilled_table_label_uses_immediate_value_cell_only():
    """一行多组 label/value 时，不应把后续空格误报给前一个已填字段。"""
    from docx import Document

    doc = Document()
    table = doc.add_table(rows=1, cols=5)
    cells = table.rows[0].cells
    cells[0].text = "联系方式"
    cells[1].text = "传  真"
    cells[2].text = "0595-28239688"
    cells[3].text = "网  址"
    cells[4].text = ""
    cells[4].paragraphs[0].add_run("____").underline = True

    remaining = scan_unfilled_placeholders(doc)
    canonical = {item["canonical_field"] for item in remaining}
    assert "传真" not in canonical, remaining


def test_scan_unfilled_paragraph_prefix_value_is_not_reported_for_later_blank():
    from docx import Document

    doc = Document()
    phone = doc.add_paragraph()
    phone.add_run("电话：13665935816传真：")
    phone.add_run("____").underline = True
    postal = doc.add_paragraph()
    postal.add_run("邮编：362100地址：")
    postal.add_run("____").underline = True

    remaining = scan_unfilled_placeholders(doc)
    canonical = {item["canonical_field"] for item in remaining}
    assert "手机号码" not in canonical, remaining
    assert "邮政编码" not in canonical, remaining


def main() -> None:
    tests = [
        test_canonical_field_for_common_labels,
        test_canonical_field_for_unknown_label_returns_empty,
        test_looks_like_business_label_rules,
        test_scan_unfilled_reports_label_slots_and_skips_anonymous_signature_slots,
        test_scan_unfilled_dedups_by_canonical_field,
        test_hint_placeholder_detection,
        test_scan_unfilled_recognizes_hint_run_as_unfilled,
        test_scan_unfilled_table_label_uses_immediate_value_cell_only,
        test_scan_unfilled_paragraph_prefix_value_is_not_reported_for_later_blank,
    ]
    for test in tests:
        test()
        print(f"  ok  {test.__name__}")
    print(f"\n通过 {len(tests)} / {len(tests)} 个回归用例。")


if __name__ == "__main__":
    main()
