"""inspect_bid_fill_requirements 回归测试：提问必须与 fill_plan 同步。

直接运行：
    python tests/test_inspect_fill_plan.py

覆盖核心修复：inspect 在模板副本上套用 fill_plan 后再扫描剩余空位，
因此 fill_plan 已填的字段不会被当成缺失来问（不会带空值提问），
仍空白的字段才进入 confirmation_items。
"""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE.parent))

from tools import inspect_bid_fill_requirements  # noqa: E402


def _build_session() -> Path:
    """搭一个最小会话：模板（投标人 + 法定代表人两个空位）+ fill_plan（只填投标人）。"""
    from docx import Document

    session = Path(tempfile.mkdtemp(prefix="inspect-fillplan-"))
    ws = session / "投标文件生成与编辑"
    tpl_dir = ws / "原始资料" / "投标模板"
    tpl_dir.mkdir(parents=True)
    (ws / "原始资料" / "公司资质").mkdir(parents=True)
    plan_dir = ws / "智能填写"
    plan_dir.mkdir(parents=True)

    doc = Document()
    p1 = doc.add_paragraph()
    p1.add_run("投标人：")
    p1.add_run("________").underline = True
    p2 = doc.add_paragraph()
    p2.add_run("法定代表人：")
    p2.add_run("________").underline = True
    doc.save(str(tpl_dir / "招标文件自动拆分投标文件模板.docx"))

    plan = {
        "entries": [
            {"slot_id": "p0.r1", "value": "华信宏图建设工程有限公司", "source": "投标函 / 投标人名称"}
        ]
    }
    (plan_dir / "fill_plan.json").write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")
    return session


def test_inspect_skips_fields_filled_by_fill_plan():
    session = _build_session()
    raw = asyncio.run(inspect_bid_fill_requirements.coroutine(session_dir=str(session)))
    report = json.loads(raw)
    asked = {item["field"] for item in report["confirmation_items"]}
    # 已被 fill_plan 填上的"投标人名称"不应再被问
    assert "投标人名称" not in asked, report
    # 仍空白的"法定代表人姓名"应被问
    assert any("法定代表人" in f for f in asked), report
    # 没有任何提问项是空 field（修复前会出现带空值的 template_required_missing）
    for item in report["confirmation_items"]:
        assert item.get("field"), item
    assert report["filled_slot_count"] >= 1, report
    assert report["status"] == "needs_user_confirmation", report


def test_inspect_ready_when_fill_plan_covers_all():
    """fill_plan 把全部带 label 的空位都填了 → status=ready，不提问。"""
    from docx import Document

    session = Path(tempfile.mkdtemp(prefix="inspect-ready-"))
    ws = session / "投标文件生成与编辑"
    tpl_dir = ws / "原始资料" / "投标模板"
    tpl_dir.mkdir(parents=True)
    (ws / "原始资料" / "公司资质").mkdir(parents=True)
    plan_dir = ws / "智能填写"
    plan_dir.mkdir(parents=True)

    doc = Document()
    p1 = doc.add_paragraph()
    p1.add_run("投标人：")
    p1.add_run("________").underline = True
    doc.save(str(tpl_dir / "招标文件自动拆分投标文件模板.docx"))

    plan = {"entries": [{"slot_id": "p0.r1", "value": "华信宏图建设工程有限公司"}]}
    (plan_dir / "fill_plan.json").write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")

    raw = asyncio.run(inspect_bid_fill_requirements.coroutine(session_dir=str(session)))
    report = json.loads(raw)
    assert report["status"] == "ready", report
    assert report["confirmation_items"] == [], report


def test_inspect_needs_fill_plan_when_missing():
    """没有 fill_plan.json 时返回 needs_fill_plan，而不是用旧逻辑乱问。"""
    from docx import Document

    session = Path(tempfile.mkdtemp(prefix="inspect-nofp-"))
    ws = session / "投标文件生成与编辑"
    tpl_dir = ws / "原始资料" / "投标模板"
    tpl_dir.mkdir(parents=True)
    (ws / "原始资料" / "公司资质").mkdir(parents=True)
    doc = Document()
    doc.add_paragraph("投标人：").add_run("____").underline = True
    doc.save(str(tpl_dir / "招标文件自动拆分投标文件模板.docx"))

    raw = asyncio.run(inspect_bid_fill_requirements.coroutine(session_dir=str(session)))
    report = json.loads(raw)
    assert report["status"] == "needs_fill_plan", report


def main() -> None:
    tests = [
        test_inspect_skips_fields_filled_by_fill_plan,
        test_inspect_ready_when_fill_plan_covers_all,
        test_inspect_needs_fill_plan_when_missing,
    ]
    for test in tests:
        test()
        print(f"  ok  {test.__name__}")
    print(f"\n通过 {len(tests)} / {len(tests)} 个回归用例。")


if __name__ == "__main__":
    main()
