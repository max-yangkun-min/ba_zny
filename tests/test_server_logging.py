from __future__ import annotations

import pytest

import logging
from pathlib import Path

from blade_agent.server import app as app_module


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _remove_file_handlers(log_path: Path) -> None:
    resolved = log_path.resolve()
    for logger_name in ("", "uvicorn", "uvicorn.error", "uvicorn.access"):
        target_logger = logging.getLogger(logger_name)
        for handler in list(target_logger.handlers):
            base_filename = getattr(handler, "baseFilename", None)
            if base_filename and Path(base_filename).resolve() == resolved:
                target_logger.removeHandler(handler)
                handler.close()


def test_configure_server_file_logging_writes_to_fixed_path(tmp_path: Path) -> None:
    log_path = tmp_path / "logs" / "server.log"
    _remove_file_handlers(log_path)

    try:
        resolved = app_module._configure_server_file_logging(log_path)
        logging.getLogger("blade_agent.test.server_logging").info("hello server log")

        for logger_name in ("", "uvicorn", "uvicorn.error", "uvicorn.access"):
            for handler in logging.getLogger(logger_name).handlers:
                flush = getattr(handler, "flush", None)
                if callable(flush):
                    flush()

        assert resolved == log_path.resolve()
        assert log_path.is_file()
        assert "hello server log" in log_path.read_text(encoding="utf-8")
    finally:
        _remove_file_handlers(log_path)


def test_create_app_logs_document_reader_config(
    tmp_path: Path,
    monkeypatch,
    caplog,
) -> None:
    log_path = tmp_path / "logs" / "server.log"
    skills_path = tmp_path / "skills"
    workspace_path = tmp_path / "workspace"
    skills_path.mkdir()
    workspace_path.mkdir()

    monkeypatch.setenv("DOCUMENT_READER", "docling")
    monkeypatch.setenv("DOCLING_URL", "http://127.0.0.1:5001")
    monkeypatch.setenv("DOCLING_PATH", "D:/tools/docling")
    monkeypatch.setenv("WORKSPACE_PATH", str(workspace_path))
    monkeypatch.setenv("SKILLS_PATH", str(skills_path))

    from blade_agent.host.tool_host._document_reader_config import clear_document_reader_config_cache

    _remove_file_handlers(log_path)
    clear_document_reader_config_cache()

    try:
        with caplog.at_level(logging.INFO, logger="blade_agent.server.app"):
            app_module._configure_server_file_logging(log_path)
            app_module.create_app(workspace=workspace_path, skills_path=skills_path)

        assert "document reader config:" in caplog.text
        assert "reader=docling" in caplog.text
        assert "docling_url=http://127.0.0.1:5001" in caplog.text
        assert "docling_path=D:/tools/docling" in caplog.text
    finally:
        clear_document_reader_config_cache()
        _remove_file_handlers(log_path)
