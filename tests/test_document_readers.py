from __future__ import annotations

import importlib.util
import shutil
import sys
import types
from pathlib import Path

import httpx
import pytest

from blade_agent.host.tool_host import _document_readers as readers
from blade_agent.host.tool_host._document_reader_config import DocumentReaderConfig


@pytest.fixture(autouse=True)
def _clear_docling_cache() -> None:
    if hasattr(readers._docling_available, "cache_clear"):
        readers._docling_available.cache_clear()
    yield
    if hasattr(readers._docling_available, "cache_clear"):
        readers._docling_available.cache_clear()


def test_detect_document_kind() -> None:
    assert readers.detect_document_kind(Path("a.pdf")) == "pdf"
    assert readers.detect_document_kind(Path("a.docx")) == "docx"
    assert readers.detect_document_kind(Path("a.doc")) == "doc"
    assert readers.detect_document_kind(Path("a.xlsx")) == "xlsx"
    assert readers.detect_document_kind(Path("a.xlsm")) == "xlsx"
    assert readers.detect_document_kind(Path("a.xls")) == "xls"
    assert readers.detect_document_kind(Path("a.xlsb")) == "xlsb"
    assert readers.detect_document_kind(Path("a.txt")) is None


def test_legacy_kinds_never_use_docling(monkeypatch) -> None:
    monkeypatch.setattr(readers, "_docling_available", lambda: True)
    monkeypatch.setattr(
        readers,
        "get_document_reader_config",
        lambda: DocumentReaderConfig(reader="docling"),
    )

    assert readers._should_use_docling("doc", None) is False
    assert readers._should_use_docling("xls", None) is False
    assert readers._should_use_docling("xlsb", None) is False


def test_default_light_reader_disables_docling_routing_even_when_installed(monkeypatch) -> None:
    monkeypatch.setattr(readers, "_docling_available", lambda: True)
    monkeypatch.setattr(
        readers,
        "get_document_reader_config",
        lambda: DocumentReaderConfig(reader="light"),
    )

    assert readers._should_use_docling("pdf", None) is False
    assert readers._should_use_docling("docx", None) is False
    assert readers._should_use_docling("xlsx", None) is False


def test_docling_url_marks_heavy_reader_as_available(monkeypatch) -> None:
    monkeypatch.setattr(
        readers,
        "get_document_reader_config",
        lambda: DocumentReaderConfig(
            reader="docling",
            docling_url="http://127.0.0.1:5001",
        ),
    )

    assert readers._docling_available() is True
    assert readers._should_use_docling("docx", None) is True


def test_docling_path_is_added_to_import_lookup(monkeypatch, tmp_path: Path) -> None:
    package_root = tmp_path / "site-packages"
    package_root.mkdir()

    original_find_spec = importlib.util.find_spec

    def _fake_find_spec(name: str):
        if name == "docling" and str(package_root.resolve()) in sys.path:
            return object()
        return original_find_spec(name)

    monkeypatch.setattr(importlib.util, "find_spec", _fake_find_spec)
    monkeypatch.setattr(
        readers,
        "get_document_reader_config",
        lambda: DocumentReaderConfig(
            reader="docling",
            docling_path=str(package_root),
        ),
    )

    assert readers._docling_available() is True


def test_read_document_uses_light_when_docling_is_available_but_disabled(
    monkeypatch,
    tmp_path: Path,
) -> None:
    target = tmp_path / "sample.docx"
    target.write_text("stub", encoding="utf-8")
    monkeypatch.setattr(
        readers,
        "get_document_reader_config",
        lambda: DocumentReaderConfig(reader="light"),
    )

    monkeypatch.setattr(
        readers,
        "_read_document_heavy",
        lambda file_path, *, kind: ("heavy content", {"parser": "docling", "document_kind": kind}),
    )
    monkeypatch.setattr(
        readers,
        "_read_document_light",
        lambda file_path, *, kind, pages: ("light content", {"parser": "light", "document_kind": kind}),
    )

    content, metadata = readers.read_document(target)

    assert content == "light content"
    assert metadata == {"parser": "light", "document_kind": "docx"}


def test_read_document_falls_back_to_light_when_heavy_fails(
    monkeypatch,
    tmp_path: Path,
) -> None:
    target = tmp_path / "sample.docx"
    target.write_text("stub", encoding="utf-8")
    monkeypatch.setattr(
        readers,
        "get_document_reader_config",
        lambda: DocumentReaderConfig(reader="docling"),
    )

    monkeypatch.setattr(readers, "_should_use_docling", lambda kind, pages: True)

    def _raise(*args, **kwargs):
        raise RuntimeError("boom")

    monkeypatch.setattr(readers, "_read_document_heavy", _raise)
    monkeypatch.setattr(
        readers,
        "_read_document_light",
        lambda file_path, *, kind, pages: ("light content", {"parser": "light", "document_kind": kind}),
    )

    content, metadata = readers.read_document(target)

    assert content == "light content"
    assert metadata == {"parser": "light", "document_kind": "docx"}


def test_read_document_heavy_uses_docling_service(monkeypatch, tmp_path: Path) -> None:
    target = tmp_path / "sample.docx"
    target.write_text("stub", encoding="utf-8")

    def _fake_post(url: str, *, json: dict, timeout: httpx.Timeout):
        assert url == "http://127.0.0.1:5001/v1/convert/source"
        assert json["sources"][0]["kind"] == "file"
        assert json["sources"][0]["filename"] == "sample.docx"
        assert json["options"]["to_formats"] == ["md", "txt"]
        assert isinstance(timeout, httpx.Timeout)

        class _Response:
            def raise_for_status(self) -> None:
                return None

            def json(self) -> dict[str, object]:
                return {"document": {"md_content": "# converted"}}

        return _Response()

    monkeypatch.setattr(readers.httpx, "post", _fake_post)

    content, metadata = readers._read_document_with_docling_service(
        target,
        kind="docx",
        base_url="http://127.0.0.1:5001/",
    )

    assert content == "# converted"
    assert metadata == {"parser": "docling", "document_kind": "docx"}


def test_read_excel_legacy_via_calamine(monkeypatch, tmp_path: Path) -> None:
    class _FakeSheet:
        def to_python(self, *, skip_empty_area=False):
            assert skip_empty_area is False
            return [["Name", "Amount"], ["Plan A", 120.0], ["Plan B", True]]

    class _FakeWorkbook:
        sheet_names = ["Sheet1"]

        def get_sheet_by_name(self, name: str):
            assert name == "Sheet1"
            return _FakeSheet()

    class _FakeCalamineWorkbook:
        @staticmethod
        def from_path(path: str):
            assert path.endswith("sample.xls")
            return _FakeWorkbook()

    monkeypatch.setitem(
        sys.modules,
        "python_calamine",
        types.SimpleNamespace(CalamineWorkbook=_FakeCalamineWorkbook),
    )

    target = tmp_path / "sample.xls"
    target.write_bytes(b"stub")

    content, metadata = readers.read_document(target)

    assert "--- Sheet: Sheet1 ---" in content
    assert "row 1: Name | Amount" in content
    assert "row 2: Plan A | 120" in content
    assert "row 3: Plan B | TRUE" in content
    assert metadata == {"parser": "legacy", "document_kind": "xls"}


def test_read_doc_legacy_falls_back_to_antiword(monkeypatch, tmp_path: Path) -> None:
    target = tmp_path / "sample.doc"
    target.write_bytes(b"stub")

    monkeypatch.setattr(
        readers,
        "_read_doc_with_word_com",
        lambda path: (_ for _ in ()).throw(RuntimeError("word com unavailable")),
    )
    monkeypatch.setattr(
        readers,
        "_read_doc_with_soffice",
        lambda path: (_ for _ in ()).throw(RuntimeError("soffice unavailable")),
    )
    monkeypatch.setattr(readers, "_read_doc_with_antiword", lambda path: "legacy doc text")

    content, metadata = readers.read_document(target)

    assert content == "legacy doc text"
    assert metadata == {"parser": "legacy", "document_kind": "doc"}


def test_read_pdf_light_auto_paginates_without_frontend_error(monkeypatch, tmp_path: Path) -> None:
    class _FakePage:
        def __init__(self, index: int) -> None:
            self.index = index

        def get_text(self, *, sort: bool = False) -> str:
            assert sort is True
            return f"content-{self.index + 1}"

    class _FakeDoc:
        def __init__(self, total_pages: int) -> None:
            self.total_pages = total_pages

        def __len__(self) -> int:
            return self.total_pages

        def __getitem__(self, index: int) -> _FakePage:
            return _FakePage(index)

        def close(self) -> None:
            return None

    monkeypatch.setitem(sys.modules, "pymupdf", types.SimpleNamespace(open=lambda _: _FakeDoc(16)))
    monkeypatch.setattr(
        readers,
        "get_document_reader_config",
        lambda: DocumentReaderConfig(reader="light"),
    )

    target = tmp_path / "sample.pdf"
    target.write_bytes(b"stub")

    content, metadata = readers.read_document(target)

    assert "--- Page 1 / 16 ---" in content
    assert "content-1" in content
    assert "--- Page 16 / 16 ---" in content
    assert "content-16" in content
    assert metadata == {"parser": "light", "document_kind": "pdf"}


def _create_test_docx(path: Path) -> None:
    """Create a real .docx with headings, lists, and a table for testing."""
    from docx import Document

    doc = Document()
    doc.add_heading("报告标题", level=1)
    doc.add_paragraph("这是正文段落。")
    doc.add_heading("第一节", level=2)
    doc.add_paragraph("项目 A", style="List Bullet")
    doc.add_paragraph("项目 B", style="List Bullet")
    table = doc.add_table(rows=2, cols=2)
    table.cell(0, 0).text = "姓名"
    table.cell(0, 1).text = "金额"
    table.cell(1, 0).text = "张三"
    table.cell(1, 1).text = "100"
    doc.save(str(path))


def test_read_docx_light_produces_markdown(tmp_path: Path) -> None:
    target = tmp_path / "sample.docx"
    _create_test_docx(target)

    content, metadata = readers.read_document(target)

    assert metadata["parser"] == "light"
    assert metadata["document_kind"] == "docx"
    # 标题转为 markdown
    assert "# 报告标题" in content
    assert "## 第一节" in content
    # 列表项带 bullet
    assert "- 项目 A" in content
    assert "- 项目 B" in content
    # 表格为 markdown 格式
    assert "| 姓名 | 金额 |" in content
    assert "| --- | --- |" in content
    assert "| 张三 | 100 |" in content


def test_read_docx_light_empty_document(tmp_path: Path) -> None:
    from docx import Document

    target = tmp_path / "empty.docx"
    Document().save(str(target))

    content, metadata = readers.read_document(target)

    assert "未从 DOCX 中提取到文本" in content


@pytest.mark.skipif(
    not shutil.which("antiword"),
    reason="antiword not installed",
)
def test_read_doc_with_real_antiword(tmp_path: Path) -> None:
    """End-to-end: textutil creates .doc, antiword extracts text."""
    import subprocess

    src = tmp_path / "input.txt"
    src.write_text("Hello World", encoding="utf-8")
    doc_file = tmp_path / "sample.doc"

    # macOS textutil can create .doc from plain text
    if not shutil.which("textutil"):
        pytest.skip("textutil not available (non-macOS)")
    subprocess.run(
        ["textutil", "-convert", "doc", str(src), "-output", str(doc_file)],
        check=True,
    )

    content, metadata = readers.read_document(doc_file)

    assert "Hello World" in content
    assert metadata["parser"] == "legacy"
    assert metadata["document_kind"] == "doc"
