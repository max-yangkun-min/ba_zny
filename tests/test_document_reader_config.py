from __future__ import annotations

from blade_agent.host.tool_host import _document_reader_config as config_module


def test_document_reader_config_defaults_to_light(monkeypatch) -> None:
    monkeypatch.delenv("DOCUMENT_READER", raising=False)
    monkeypatch.delenv("DOCLING_PATH", raising=False)
    monkeypatch.delenv("DOCLING_URL", raising=False)
    config_module.clear_document_reader_config_cache()

    try:
        config = config_module.get_document_reader_config()
    finally:
        config_module.clear_document_reader_config_cache()

    assert config.reader == "light"
    assert config.docling_path == ""
    assert config.docling_url == ""


def test_document_reader_config_reads_docling_settings(monkeypatch) -> None:
    monkeypatch.setenv("DOCUMENT_READER", "docling")
    monkeypatch.setenv("DOCLING_PATH", "D:/tools/docling")
    monkeypatch.setenv("DOCLING_URL", "http://127.0.0.1:5001")
    config_module.clear_document_reader_config_cache()

    try:
        config = config_module.get_document_reader_config()
        summary = config_module.describe_document_reader_config(config)
    finally:
        config_module.clear_document_reader_config_cache()

    assert config.reader == "docling"
    assert config.docling_path == "D:/tools/docling"
    assert config.docling_url == "http://127.0.0.1:5001"
    assert "reader=docling" in summary
    assert "docling_path=D:/tools/docling" in summary
    assert "docling_url=http://127.0.0.1:5001" in summary


def test_document_reader_config_rejects_auto_and_falls_back_to_light(monkeypatch) -> None:
    monkeypatch.setenv("DOCUMENT_READER", "auto")
    config_module.clear_document_reader_config_cache()

    try:
        config = config_module.get_document_reader_config()
    finally:
        config_module.clear_document_reader_config_cache()

    assert config.reader == "light"
