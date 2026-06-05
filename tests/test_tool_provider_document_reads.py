from __future__ import annotations

from pathlib import Path
from zipfile import ZipFile

import pytest

from blade_agent.core.protocols.execution import EditResult, ReadResult, WriteResult
from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.tool_host import FileToolProvider
from blade_agent.host.tool_host import file_ops as file_ops_module


class FakeFileSystem:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.read_calls: list[tuple[str, int, int | None]] = []
        self.write_calls: list[tuple[str, str]] = []
        self.edit_calls: list[tuple[str, str, str]] = []
        self._edited = False
        self._reads = {
            "notes.txt": ReadResult("alpha\nbeta\n", "sum-1", 2),
            "edited.txt": ReadResult("one\ntwo\n", "sum-2", 2),
        }

    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        self.read_calls.append((path, offset, limit))
        name = Path(path).name
        if name == "edited.txt" and self._edited:
            return ReadResult("one\nthree\n", "sum-3", 2)
        return self._reads[name]

    async def read_file_bytes(self, path: str) -> bytes:
        marker = "/智能助手工作空间/"
        if marker in path:
            _, _, relative = path.partition(marker)
            parts = relative.split("/", 1)
            relative_path = parts[1] if len(parts) > 1 else ""
            host_path = self.root / relative_path
        else:
            host_path = self.root / path
        return host_path.read_bytes()

    async def write_file(self, path: str, content: str) -> WriteResult:
        self.write_calls.append((path, content))
        return WriteResult(chars_written=len(content), path=f"/tmp/{Path(path).name}")

    async def edit_file(self, path: str, old: str, new: str) -> EditResult:
        self.edit_calls.append((path, old, new))
        self._edited = True
        return EditResult(path=f"/tmp/{Path(path).name}")


def _context(tmp_path: Path) -> ToolCallContext:
    return ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
    )


def _display_path(tmp_path: Path, filename: str) -> str:
    return f"/root/智能助手工作空间/{tmp_path.name}/{filename}"


def _write_minimal_docx(path: Path) -> None:
    document_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>妞ゅ湱娲扮粻鈧禒?/w:t></w:r></w:p>
    <w:p><w:r><w:t>缁楊兛绔村▓鍨劀閺?/w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>閸?</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>閸?</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>
"""
    with ZipFile(path, "w") as archive:
        archive.writestr("[Content_Types].xml", "")
        archive.writestr("word/document.xml", document_xml)


def _write_minimal_xlsx(path: Path) -> None:
    workbook_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
 xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Sheet1" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>
"""
    rels_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>
"""
    shared_strings_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
  <si><t>妞ゅ湱娲?/t></si>
  <si><t>闁叉垿顤?/t></si>
  <si><t>閺傝顢岮</t></si>
  <si><t>閺傝顢岯</t></si>
</sst>
"""
    sheet1_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>2</v></c>
      <c r="B2"><v>120</v></c>
    </row>
    <row r="3">
      <c r="A3" t="s"><v>3</v></c>
      <c r="B3"><v>80</v></c>
    </row>
  </sheetData>
</worksheet>
"""
    with ZipFile(path, "w") as archive:
        archive.writestr("[Content_Types].xml", "")
        archive.writestr("xl/workbook.xml", workbook_xml)
        archive.writestr("xl/_rels/workbook.xml.rels", rels_xml)
        archive.writestr("xl/sharedStrings.xml", shared_strings_xml)
        archive.writestr("xl/worksheets/sheet1.xml", sheet1_xml)


@pytest.mark.asyncio
async def test_file_tool_provider_reads_docx_in_light_mode(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = FileToolProvider(FakeFileSystem(tmp_path))
    target = tmp_path / "report.docx"
    _write_minimal_docx(target)

    monkeypatch.setattr(
        file_ops_module,
        "read_document",
        lambda path, *, pages=None: (
            "--- DOCX ---\n????\n?????\n[table]\n?1 | ?2",
            {"parser": "light", "document_kind": "docx"},
        ),
    )

    result = await provider.call_tool(
        "Read",
        {"file_path": "report.docx"},
        context=_context(tmp_path),
    )

    assert "docling" not in result.output
    assert "????" in result.output
    assert "?????" in result.output
    assert "?1 | ?2" in result.output
    assert result.metadata == {
        "total_lines": 5,
        "offset": 1,
        "parser": "light",
        "document_kind": "docx",
            "path": _display_path(tmp_path, "report.docx"),
        "readonly": True,
    }


@pytest.mark.asyncio
async def test_file_tool_provider_reads_xlsx_in_light_mode(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = FileToolProvider(FakeFileSystem(tmp_path))
    target = tmp_path / "sheet.xlsx"
    _write_minimal_xlsx(target)

    monkeypatch.setattr(
        file_ops_module,
        "read_document",
        lambda path, *, pages=None: (
            "--- Sheet: Sheet1 ---\nrow 1: ?? | ??\nrow 2: ??A | 120\nrow 3: ??B | 80",
            {"parser": "light", "document_kind": "xlsx"},
        ),
    )

    result = await provider.call_tool(
        "Read",
        {"file_path": "sheet.xlsx"},
        context=_context(tmp_path),
    )

    assert "docling" not in result.output
    assert "Sheet1" in result.output
    assert "row 1: ?? | ??" in result.output
    assert "row 2: ??A | 120" in result.output
    assert result.metadata == {
        "total_lines": 4,
        "offset": 1,
        "parser": "light",
        "document_kind": "xlsx",
            "path": _display_path(tmp_path, "sheet.xlsx"),
        "readonly": True,
    }


@pytest.mark.asyncio
async def test_file_tool_provider_reads_xls_via_legacy_reader(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = FileToolProvider(FakeFileSystem(tmp_path))
    target = tmp_path / "sheet.xls"
    target.write_bytes(b"stub")

    monkeypatch.setattr(
        file_ops_module,
        "read_document",
        lambda path, *, pages=None: (
            "--- Sheet: Sheet1 ---\nrow 1: Name | Amount\nrow 2: Plan A | 120",
            {"parser": "legacy", "document_kind": "xls"},
        ),
    )

    result = await provider.call_tool(
        "Read",
        {"file_path": "sheet.xls"},
        context=_context(tmp_path),
    )

    assert "Sheet1" in result.output
    assert "row 2: Plan A | 120" in result.output
    assert "??docling" not in result.output
    assert result.metadata == {
        "total_lines": 3,
        "offset": 1,
        "parser": "legacy",
        "document_kind": "xls",
            "path": _display_path(tmp_path, "sheet.xls"),
        "readonly": True,
    }


@pytest.mark.asyncio
async def test_file_tool_provider_reads_pdf_with_pages_via_document_reader(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = FileToolProvider(FakeFileSystem(tmp_path))
    target = tmp_path / "report.pdf"
    target.write_bytes(b"%PDF-1.4")

    monkeypatch.setattr(
        file_ops_module,
        "read_document",
        lambda path, *, pages=None: (
            f"--- ? 2 ? / ? 3 ? ---\nselected via {pages}",
            {"parser": "light", "document_kind": "pdf"},
        ),
    )

    result = await provider.call_tool(
        "Read",
        {"file_path": "report.pdf", "pages": "2"},
        context=_context(tmp_path),
    )

    assert "docling" not in result.output
    assert "selected via 2" in result.output
    assert result.metadata == {
        "total_lines": 2,
        "offset": 1,
        "parser": "light",
        "document_kind": "pdf",
            "path": _display_path(tmp_path, "report.pdf"),
        "readonly": True,
    }


@pytest.mark.asyncio
async def test_file_tool_provider_reads_image_pdf_as_multimodal_when_supported(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = FileToolProvider(FakeFileSystem(tmp_path))
    target = tmp_path / "scan.pdf"
    target.write_bytes(b"%PDF-1.4")

    monkeypatch.setattr(
        file_ops_module,
        "read_document",
        lambda path, *, pages=None: (
            "--- Page 1 / 2 ---\n\n--- Page 2 / 2 ---",
            {"parser": "light", "document_kind": "pdf"},
        ),
    )
    monkeypatch.setattr(
        file_ops_module,
        "render_pdf_pages_as_data_urls",
        lambda path, *, pages=None: (
            [
                "data:image/png;base64,AAA",
                "data:image/png;base64,BBB",
            ],
            2,
        ),
    )

    result = await provider.call_tool(
        "Read",
        {"file_path": "scan.pdf"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert "已读取 PDF 图片页面" in result.output
    assert result.extra_content == [
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAA"}},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,BBB"}},
    ]
    assert result.metadata is not None
    assert result.metadata["document_kind"] == "pdf"
    assert result.metadata["preview_pages"] == 2
    assert result.metadata["readonly"] is True


@pytest.mark.asyncio
async def test_file_tool_provider_keeps_text_for_pdf_with_extractable_text(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = FileToolProvider(FakeFileSystem(tmp_path))
    target = tmp_path / "text.pdf"
    target.write_bytes(b"%PDF-1.4")
    rendered = {"called": False}

    monkeypatch.setattr(
        file_ops_module,
        "read_document",
        lambda path, *, pages=None: (
            "--- Page 1 / 1 ---\nbusiness text",
            {"parser": "light", "document_kind": "pdf"},
        ),
    )

    def _unexpected_render(path: Path, *, pages: str | None = None) -> tuple[list[str], int]:
        rendered["called"] = True
        return (["data:image/png;base64,AAA"], 1)

    monkeypatch.setattr(file_ops_module, "render_pdf_pages_as_data_urls", _unexpected_render)

    result = await provider.call_tool(
        "Read",
        {"file_path": "text.pdf"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert "business text" in result.output
    assert rendered["called"] is False
    assert result.extra_content is None


@pytest.mark.asyncio
async def test_file_tool_provider_prefers_docling_when_available(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = FileToolProvider(FakeFileSystem(tmp_path))
    target = tmp_path / "report.docx"
    target.write_text("stub", encoding="utf-8")

    monkeypatch.setattr(
        file_ops_module,
        "read_document",
        lambda path, *, pages=None: (
            "Heavy line 1\nHeavy line 2",
            {"parser": "docling", "document_kind": "docx"},
        ),
    )

    result = await provider.call_tool(
        "Read",
        {"file_path": "report.docx"},
        context=_context(tmp_path),
    )

    assert "docling" not in result.output
    assert "Heavy line 1" in result.output
    assert result.metadata == {
        "total_lines": 2,
        "offset": 1,
        "parser": "docling",
        "document_kind": "docx",
            "path": _display_path(tmp_path, "report.docx"),
        "readonly": True,
    }


@pytest.mark.asyncio
async def test_file_tool_provider_reads_doc_via_legacy_reader(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = FileToolProvider(FakeFileSystem(tmp_path))
    target = tmp_path / "legacy.doc"
    target.write_bytes(b"binary")

    monkeypatch.setattr(
        file_ops_module,
        "read_document",
        lambda path, *, pages=None: (
            "legacy doc body",
            {"parser": "legacy", "document_kind": "doc"},
        ),
    )

    result = await provider.call_tool(
        "Read",
        {"file_path": "legacy.doc"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert "legacy doc body" in result.output
    assert result.metadata == {
        "total_lines": 1,
        "offset": 1,
        "parser": "legacy",
        "document_kind": "doc",
            "path": _display_path(tmp_path, "legacy.doc"),
        "readonly": True,
    }
