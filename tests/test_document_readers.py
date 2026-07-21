from __future__ import annotations

import importlib.util
import sys
import types
from pathlib import Path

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
    expected = {
        "a.pdf": "pdf",
        "a.docx": "docx",
        "a.doc": "doc",
        "a.pptx": "pptx",
        "a.ppt": "ppt",
        "a.xlsx": "xlsx",
        "a.xlsm": "xlsx",
        "a.xls": "xls",
        "a.xlsb": "xlsb",
    }
    for filename, kind in expected.items():
        assert readers.detect_document_kind(Path(filename)) == kind
    assert readers.detect_document_kind(Path("a.txt")) is None


def test_only_pdf_uses_docling(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(readers, "_docling_available", lambda: True)
    monkeypatch.setattr(
        readers,
        "get_document_reader_config",
        lambda: DocumentReaderConfig(reader="docling"),
    )

    assert readers._should_use_docling("pdf", None) is True
    for kind in ("docx", "doc", "pptx", "ppt", "xlsx", "xls", "xlsb"):
        assert readers._should_use_docling(kind, None) is False


def test_docling_path_is_added_to_import_lookup(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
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
        lambda: DocumentReaderConfig(reader="docling", docling_path=str(package_root)),
    )

    assert readers._docling_available() is True


def test_read_document_rejects_office_files() -> None:
    with pytest.raises(ValueError, match="OfficeCLI"):
        readers.read_document(Path("sample.docx"))


def test_read_pdf_light_auto_paginates_without_frontend_error(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    class _FakePage:
        def __init__(self, index: int) -> None:
            self.index = index

        def get_text(self, *, sort: bool = False) -> str:
            assert sort is True
            return f"content-{self.index + 1}"

    class _FakeDoc:
        def __len__(self) -> int:
            return 16

        def __getitem__(self, index: int) -> _FakePage:
            return _FakePage(index)

        def close(self) -> None:
            return None

    monkeypatch.setitem(sys.modules, "pymupdf", types.SimpleNamespace(open=lambda _: _FakeDoc()))
    monkeypatch.setattr(
        readers,
        "get_document_reader_config",
        lambda: DocumentReaderConfig(reader="light"),
    )
    target = tmp_path / "sample.pdf"
    target.write_bytes(b"stub")

    content, metadata = readers.read_document(target)

    assert "--- Page 1 / 16 ---" in content
    assert "content-16" in content
    assert metadata == {"parser": "light", "document_kind": "pdf"}
