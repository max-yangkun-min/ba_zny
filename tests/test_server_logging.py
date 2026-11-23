from __future__ import annotations

import asyncio
import logging
from pathlib import Path
from threading import Event

import pytest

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
            app_module.create_app(workspace=workspace_path)

        assert "document reader config:" in caplog.text
        assert "reader=docling" in caplog.text
        assert "docling_url=http://127.0.0.1:5001" in caplog.text
        assert "docling_path=D:/tools/docling" in caplog.text
    finally:
        clear_document_reader_config_cache()
        _remove_file_handlers(log_path)


@pytest.mark.parametrize("access_log", [None, True, False], ids=["default", "enabled", "disabled"])
def test_uvicorn_records_written_once_after_reconfiguration(tmp_path: Path, access_log) -> None:
    import uvicorn

    log_path = tmp_path / "server.log"
    names = ("", "blade_agent", "uvicorn", "uvicorn.error", "uvicorn.access")
    saved = {name: (list(logging.getLogger(name).handlers),
                    logging.getLogger(name).propagate, logging.getLogger(name).level)
             for name in names}
    try:
        for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
            logging.getLogger(name).handlers = []
            logging.getLogger(name).propagate = True
        if access_log is not None:
            uvicorn.Config("unused:app", access_log=access_log)
        app_module._configure_server_file_logging(log_path)
        app_module._configure_server_file_logging(log_path)
        file_handlers = {
            handler for name in names for handler in logging.getLogger(name).handlers
            if getattr(handler, "baseFilename", None) == str(log_path)
        }
        assert len(file_handlers) == 1
        for name in names:
            logging.getLogger(name).warning("ONCE_%s_END", name or "root")
        for name in names:
            for handler in logging.getLogger(name).handlers:
                handler.flush()
        content = log_path.read_text()
        for name in names:
            expected = 0 if name == "uvicorn.access" and access_log is False else 1
            assert content.count(f"ONCE_{name or 'root'}_END") == expected
    finally:
        _remove_file_handlers(log_path)
        for name, (handlers, propagate, level) in saved.items():
            target = logging.getLogger(name)
            target.handlers, target.propagate, target.level = handlers, propagate, level


@pytest.mark.asyncio
async def test_full_file_log_queue_does_not_wait_for_writer(tmp_path, monkeypatch, capsys) -> None:
    from blade_agent.server.file_logging import ServerFileHandler

    handler = ServerFileHandler(tmp_path / "server.log")
    entered, release = Event(), Event()
    record = logging.LogRecord("uvicorn.access", logging.INFO, __file__, 0, "burst", (), None)

    def block_writer(_record):
        entered.set()
        release.wait(timeout=5)

    monkeypatch.setattr(logging, "raiseExceptions", True)
    monkeypatch.setattr(handler.output, "emit", block_writer)
    try:
        handler.handle(record)
        assert await asyncio.to_thread(entered.wait, 5)
        overflow = 100
        for _ in range(handler.records.maxsize + overflow):
            handler.handle(record)
        await asyncio.sleep(0)
        assert handler.records.full()
        assert handler.dropped_records == overflow
        assert capsys.readouterr().err == ""
    finally:
        release.set()
        handler.close()


def _write_rotating_logs(path: str, worker: int, count: int) -> None:
    from blade_agent.server.file_logging import ServerFileHandler

    handler = ServerFileHandler(Path(path), max_bytes=2048, backups=3)
    try:
        for index in range(count):
            handler.handle(logging.LogRecord("worker", logging.INFO, __file__, 0,
                                            f"worker={worker} record={index} " + "x" * 100,
                                            (), None))
    finally:
        handler.close()


@pytest.mark.process
def test_shared_rotation_and_restart(tmp_path: Path) -> None:
    import multiprocessing

    path = tmp_path / "server.log"
    ctx = multiprocessing.get_context("spawn")
    for _ in range(2):  # fresh workers reopen the same logs after rotation
        workers = [ctx.Process(target=_write_rotating_logs, args=(str(path), i, 150))
                   for i in range(4)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(timeout=20)
            assert worker.exitcode == 0
        assert path.is_file()
        files = list(tmp_path.glob("server.log*"))
        assert len(files) <= 4
        assert sum(file.stat().st_size for file in files) < 4 * 2400
    _write_rotating_logs(str(path), 99, 1)
    assert "worker=99" in path.read_text()
