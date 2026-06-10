"""字段合并/冲突检测回归测试（精简版）。

参考 Word 关键词路径已删除，多源对象只剩 招标文件/图片识别/公司名/manual。
"""

from __future__ import annotations

import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE.parent))

import fields_extract  # noqa: E402


def _stub_extractors(*, tender=None, image=None, company=None):
    fields_extract._extract_tender_fields = lambda *_a, **_kw: dict(tender or {})
    fields_extract._extract_image_insight_fields = lambda *_a, **_kw: dict(image or {})
    fields_extract._extract_company_fields = lambda *_a, **_kw: dict(company or {})


def test_single_source_no_conflict():
    _stub_extractors(tender={"招标项目名称": "某项目"})
    fields = fields_extract._build_bid_fields(
        session_dir=Path("/tmp"), tender_file=None, images=[], manual_fields={},
    )
    assert fields.get("招标项目名称") == "某项目", fields


def test_manual_field_wins():
    _stub_extractors(image={"项目负责人姓名": "吴章鹏"})
    fields = fields_extract._build_bid_fields(
        session_dir=Path("/tmp"), tender_file=None, images=[],
        manual_fields={"项目负责人姓名": "陈文勇"},
    )
    assert fields.get("项目负责人姓名") == "陈文勇", fields


def test_image_and_tender_conflict_on_critical_field():
    """关键字段多源不一致 → 留空，交给填后扫描统一询问，不在兜底里瞎猜。"""
    _stub_extractors(
        tender={"项目负责人姓名": "甲"},
        image={"项目负责人姓名": "乙"},
    )
    fields = fields_extract._build_bid_fields(
        session_dir=Path("/tmp"), tender_file=None, images=[], manual_fields={},
    )
    assert "项目负责人姓名" not in fields, fields


def main() -> None:
    tests = [
        test_single_source_no_conflict,
        test_manual_field_wins,
        test_image_and_tender_conflict_on_critical_field,
    ]
    for test in tests:
        test()
        print(f"  ok  {test.__name__}")
    print(f"\n通过 {len(tests)} / {len(tests)} 个回归用例。")


if __name__ == "__main__":
    main()
