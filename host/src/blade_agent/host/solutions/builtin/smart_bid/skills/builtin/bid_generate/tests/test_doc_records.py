"""步骤 2.5「读取并整理上传文档」回归测试。

覆盖：
- make_document_reading_task：有 Word → ready + fork_batch + 任务 JSON 带 documents；无 Word → no_documents + 空 文档资料.json
- load_document_records：读回子智能体写出的 文档资料.json（多路径兜底）
- make_fill_plan_task：有 document_records 时用 organized 事实替代直接读原始 Word（reference_source=document_records）

直接运行：python tests/test_doc_records.py
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE.parent))

from doc_records import (  # noqa: E402
    DOC_RECORDS_DIRNAME,
    DOC_RECORDS_OUTPUT_NAME,
    load_document_records,
    make_document_reading_task,
)
from llm_fill import make_fill_plan_task  # noqa: E402


def _docx(path: Path, paragraphs: list[str]) -> Path:
    from docx import Document

    doc = Document()
    for text in paragraphs:
        doc.add_paragraph(text)
    path.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(path))
    return path


def _template(path: Path) -> Path:
    from docx import Document

    doc = Document()
    p = doc.add_paragraph()
    p.add_run("投标人：")
    p.add_run("________").underline = True
    path.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(path))
    return path


def test_make_task_ready_with_documents():
    ws = Path(tempfile.mkdtemp(prefix="docrec-ready-")) / "投标文件生成与编辑"
    ws.mkdir(parents=True)
    tender = _docx(ws / "原始资料" / "招标文件" / "招标文件.docx", ["招标项目名称：示范项目", "招标项目编号：ZB-001"])
    ref = _docx(ws / "ref" / "投标文件参考.docx", ["投标人名称：示范建设有限公司"])

    manifest = make_document_reading_task(workspace=ws, reference_paths=[ref], tender_path=tender)
    assert manifest["status"] == "ready", manifest
    assert manifest["document_count"] == 2, manifest
    assert "fork_batch" in manifest and manifest["fork_batch"]["agent_arguments"]["prompt"], manifest

    task = json.loads(Path(manifest["task_file"]).read_text(encoding="utf-8"))
    roles = {d["role"] for d in task["documents"]}
    assert any("招标文件原文" in r for r in roles), roles
    assert any("历史投标参考件" in r for r in roles), roles
    # 招标文件应排在第一（项目级权威来源）
    assert "招标文件原文" in task["documents"][0]["role"], task["documents"][0]


def test_make_task_no_documents_writes_empty():
    ws = Path(tempfile.mkdtemp(prefix="docrec-empty-")) / "投标文件生成与编辑"
    ws.mkdir(parents=True)
    manifest = make_document_reading_task(workspace=ws, reference_paths=[], tender_path=None)
    assert manifest["status"] == "no_documents", manifest
    assert manifest.get("do_not_fork") is True, manifest
    out = ws / DOC_RECORDS_DIRNAME / DOC_RECORDS_OUTPUT_NAME
    assert out.is_file(), out
    assert json.loads(out.read_text(encoding="utf-8"))["documents"] == []


def test_load_document_records_roundtrip():
    ws = Path(tempfile.mkdtemp(prefix="docrec-load-")) / "投标文件生成与编辑"
    rec_dir = ws / DOC_RECORDS_DIRNAME
    rec_dir.mkdir(parents=True)
    payload = {
        "documents": [
            {"source_file": "x.docx", "role": "历史投标参考件", "facts": {"投标人名称": "示范"}, "notes": ["业绩 3 个"]}
        ]
    }
    (rec_dir / DOC_RECORDS_OUTPUT_NAME).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    loaded = load_document_records(ws)
    assert loaded is not None
    assert loaded["documents"][0]["facts"]["投标人名称"] == "示范", loaded


def test_fill_plan_uses_document_records_over_raw():
    ws = Path(tempfile.mkdtemp(prefix="docrec-fill-")) / "投标文件生成与编辑"
    ws.mkdir(parents=True)
    template = _template(ws / "原始资料" / "投标模板" / "模板.docx")
    raw_ref = _docx(ws / "ref" / "参考.docx", ["这是不该被读到的原始正文"])
    records = {
        "documents": [
            {"source_file": "参考.docx", "role": "历史投标参考件", "facts": {"投标人名称": "示范建设有限公司"}, "notes": []}
        ]
    }

    manifest = make_fill_plan_task(
        workspace=ws,
        template_path=template,
        reference_paths=[raw_ref],
        tender_path=None,
        document_records=records,
    )
    assert manifest["status"] == "ready", manifest
    assert manifest["reference_source"] == "document_records", manifest

    task = json.loads(Path(manifest["task_file"]).read_text(encoding="utf-8"))
    refs = task["references"]
    assert refs and "organized" in refs[0], refs
    assert refs[0]["organized"]["facts"]["投标人名称"] == "示范建设有限公司", refs
    # 原始正文不应出现在任务里（已被整理事实替代）
    assert "不该被读到" not in json.dumps(task, ensure_ascii=False)


def test_fill_plan_falls_back_to_raw_without_records():
    ws = Path(tempfile.mkdtemp(prefix="docrec-fallback-")) / "投标文件生成与编辑"
    ws.mkdir(parents=True)
    template = _template(ws / "原始资料" / "投标模板" / "模板.docx")
    raw_ref = _docx(ws / "ref" / "参考.docx", ["投标人名称：回退读取公司"])

    manifest = make_fill_plan_task(
        workspace=ws,
        template_path=template,
        reference_paths=[raw_ref],
        tender_path=None,
        document_records=None,
    )
    assert manifest["reference_source"] == "raw_docx", manifest
    task = json.loads(Path(manifest["task_file"]).read_text(encoding="utf-8"))
    assert task["references"] and "structure" in task["references"][0], task["references"]


def main() -> None:
    tests = [
        test_make_task_ready_with_documents,
        test_make_task_no_documents_writes_empty,
        test_load_document_records_roundtrip,
        test_fill_plan_uses_document_records_over_raw,
        test_fill_plan_falls_back_to_raw_without_records,
    ]
    for test in tests:
        test()
        print(f"  ok  {test.__name__}")
    print(f"\n通过 {len(tests)} / {len(tests)} 个回归用例。")


if __name__ == "__main__":
    main()
