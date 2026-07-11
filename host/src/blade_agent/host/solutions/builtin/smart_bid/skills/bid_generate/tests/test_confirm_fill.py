"""确认值填充回归测试 —— 让"已确认信息反复被问"的循环收敛。

直接运行：
    python tests/test_confirm_fill.py

覆盖 _fill_remaining_labeled_slots：把用户确认值落到任意"带 label 且仍空"的占位
（段落下划线 / 表格格），覆盖投标函之外的全部字段；容忍"公司X"这类前缀别名。
"""

from __future__ import annotations

import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE.parent))

from template_fill import _fill_remaining_labeled_slots  # noqa: E402


def _doc():
    from docx import Document

    d = Document()
    # 段落型：地址：____
    p = d.add_paragraph()
    p.add_run("地址：")
    p.add_run("________").underline = True
    # 表格型：统一社会信用代码 / 注册资本 / 开户银行（这些是 _auto_fill_bid_letter 填不了的）
    t = d.add_table(rows=3, cols=2)
    t.rows[0].cells[0].text = "统一社会信用代码"
    t.rows[1].cells[0].text = "注册资本"
    t.rows[2].cells[0].text = "开户银行"
    return d, t


def test_fills_table_fields_by_exact_field_name():
    """按扫描上报的规范字段名（契约）传值 → 表格字段全部落位。"""
    from docx.shared import Pt  # noqa: F401  (确保 docx 可用)

    d, t = _doc()
    confirmed = {
        "地址": "福建省晋江市兴华路188号",
        "统一社会信用代码": "91350582MA2X8K9P7Q",
        "注册资本": "2000万元",
        "开户银行": "中国工商银行晋江梅岭支行",
    }
    n = _fill_remaining_labeled_slots(d, confirmed)
    assert n == 4, n
    assert "福建省晋江市兴华路188号" in d.paragraphs[0].text, d.paragraphs[0].text
    assert t.rows[0].cells[1].text == "91350582MA2X8K9P7Q"
    assert t.rows[1].cells[1].text == "2000万元"
    assert t.rows[2].cells[1].text == "中国工商银行晋江梅岭支行"


def test_tolerates_company_prefix_aliases():
    """智能体起的"公司X"别名（公司地址）应能剥前缀后落位。"""
    d, t = _doc()
    n = _fill_remaining_labeled_slots(d, {"公司地址": "某地址", "公司注册资本": "1000万元"})
    assert "某地址" in d.paragraphs[0].text, d.paragraphs[0].text
    assert t.rows[1].cells[1].text == "1000万元", t.rows[1].cells[1].text
    assert n >= 2, n


def test_does_not_overwrite_filled_slots():
    """已填的格子不被覆盖；查无对应值的不动。"""
    from docx import Document

    d = Document()
    tbl = d.add_table(rows=1, cols=2)
    tbl.rows[0].cells[0].text = "注册资本"
    tbl.rows[0].cells[1].text = "已有值888万"
    n = _fill_remaining_labeled_slots(d, {"注册资本": "2000万元"})
    assert n == 0, n
    assert tbl.rows[0].cells[1].text == "已有值888万"


def main() -> None:
    tests = [
        test_fills_table_fields_by_exact_field_name,
        test_tolerates_company_prefix_aliases,
        test_does_not_overwrite_filled_slots,
    ]
    for test in tests:
        test()
        print(f"  ok  {test.__name__}")
    print(f"\n通过 {len(tests)} / {len(tests)} 个回归用例。")


if __name__ == "__main__":
    main()
