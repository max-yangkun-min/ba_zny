"""PDF input is streamed without changing the existing converter's page contract."""
from __future__ import annotations

import asyncio
import errno
import hashlib
import random
import tempfile
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request
from starlette.requests import ClientDisconnect

from blade_agent.host.tool_host import _document_readers, _artifact_helpers
from blade_agent.server import deps, service_auth
from blade_agent.server.routes import internal_runner

ENGINE = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="alice"))


def file_digest(path: Path) -> str:
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def pdf_request(path: Path, *, pages="1", vision=True, headers=None, fault=None):
    source = path.open("rb")
    count = 0

    async def receive():
        nonlocal count
        count += 1
        if count == 2 and fault == "cancel":
            raise asyncio.CancelledError
        if count == 2 and fault == "disconnect":
            return {"type": "http.disconnect"}
        data = source.read(64 * 1024)
        return {"type": "http.request", "body": data, "more_body": bool(data)}

    values = {
        "content-type": "application/pdf", "content-length": str(path.stat().st_size),
        "x-runner-session-id": "s1", "x-runner-user-id": "alice",
        "x-runner-pages": pages, "x-runner-image-preview": "true" if vision else "false",
        "x-runner-content-sha256": file_digest(path),
    }
    values.update(headers or {})
    request = Request({"type": "http", "method": "POST", "path": "/internal/runner/convert-rich-file",
                       "headers": [(key.encode(), value.encode()) for key, value in values.items()]}, receive)

    async def forbid_whole_body():
        raise AssertionError("PDF input was buffered as a whole body")

    request.body = forbid_whole_body
    return request, source


@pytest.fixture
def temporary_inputs(monkeypatch, tmp_path):
    created = []
    original = tempfile.TemporaryDirectory

    def create(*args, **kwargs):
        directory = original(*args, **kwargs, dir=tmp_path)
        created.append(Path(directory.name))
        return directory

    monkeypatch.setattr(internal_runner.tempfile, "TemporaryDirectory", create)
    return created


@pytest.fixture
def conversion_client():
    app = FastAPI()
    app.include_router(internal_runner.router)
    app.dependency_overrides[deps.get_engine] = lambda: ENGINE
    app.dependency_overrides[service_auth.require_service_auth] = lambda: None
    with TestClient(app, raise_server_exceptions=False) as client:
        yield client


def post_pdf(client, path, *, pages="1"):
    return client.post("/internal/runner/convert-rich-file", content=path.read_bytes(), headers={
        "Content-Type": "application/pdf",
        "X-Runner-Session-ID": "s1", "X-Runner-User-ID": "alice",
        "X-Runner-Pages": pages, "X-Runner-Image-Preview": "true",
        "X-Runner-Content-SHA256": file_digest(path),
    })


@pytest.fixture(scope="module")
def pdf_sources(tmp_path_factory):
    pymupdf = pytest.importorskip("pymupdf")
    directory = tmp_path_factory.mktemp("large-pdf-inputs")
    sources = {}
    for name, count, width, height in (("four-page", 4, 2300, 1000), ("single-scan", 1, 2800, 2800)):
        path = directory / f"{name}.pdf"
        with pymupdf.open() as document:
            for index in range(count):
                page = document.new_page(width=350, height=400)
                samples = random.Random(index).randbytes(width * height * 3)
                pixmap = pymupdf.Pixmap(pymupdf.csRGB, width, height, samples, False)
                page.insert_image(page.rect, pixmap=pixmap)
            document.save(path, deflate=False)
        assert path.stat().st_size > 20 * 1024 * 1024
        sources[name] = path
    path = directory / "small.pdf"
    with pymupdf.open() as document:
        document.new_page().insert_text((30, 40), "small PDF text")
        document.save(path)
    sources["small"] = path
    return sources


@pytest.mark.asyncio
@pytest.mark.parametrize(("name", "pages", "total", "previews"), [
    ("four-page", "1", 4, 1), ("four-page", "3,1,3", 4, 2),
    ("four-page", "2-4", 4, 2), ("single-scan", "1", 1, 1),
])
async def test_large_pdf_stream_preserves_original_conversion(pdf_sources, temporary_inputs, name, pages, total, previews):
    path = pdf_sources[name]
    expected_text, expected_meta = _document_readers.read_document(path, pages=pages)
    expected_urls, _ = _artifact_helpers.render_pdf_pages_as_data_urls(path, pages=pages)
    request, source = pdf_request(path, pages=pages)
    try:
        result = await internal_runner.convert_rich_file(request, engine=ENGINE)
    finally:
        source.close()
    assert result["content"] == expected_text
    assert result["metadata"] == expected_meta
    assert result["total_pages"] == total
    assert result["preview_pages"] == previews
    urls = [part["image_url"]["url"] for part in result["extra_content"]]
    assert urls == expected_urls
    assert sum(len(url.split(",", 1)[1]) for url in urls) <= 384 * 1024
    assert temporary_inputs and all(not path.exists() for path in temporary_inputs)


@pytest.mark.asyncio
async def test_small_pdf_and_disabled_vision_keep_existing_results(pdf_sources, temporary_inputs):
    for name, pages, vision in (("small", "", True), ("four-page", "1", False)):
        path = pdf_sources[name]
        request, source = pdf_request(path, pages=pages, vision=vision)
        try:
            result = await internal_runner.convert_rich_file(request, engine=ENGINE)
        finally:
            source.close()
        content, metadata = _document_readers.read_document(path, pages=pages or None)
        assert result == {"content": content, "metadata": metadata}
    assert all(not path.exists() for path in temporary_inputs)


@pytest.mark.parametrize(("pages", "detail"), [
    ("1-21", "页码范围 1-21 超过单次请求上限 20 页。"),
    (",".join(["1"] * 21), "请求页数超过上限 20 页。"),
    ("0", "页码必须从 1 开始。"), ("2-1", "页码范围无效。"),
], ids=["range-limit", "duplicate-limit", "zero", "reversed"])
def test_pdf_selection_rejections_preserve_detail_over_http(
    pdf_sources, temporary_inputs, conversion_client, pages, detail,
):
    response = post_pdf(conversion_client, pdf_sources["small"], pages=pages)
    assert response.status_code == 400
    assert response.json() == {"detail": detail}
    assert temporary_inputs and all(not path.exists() for path in temporary_inputs)


@pytest.mark.parametrize(("error", "status"), [
    (ValueError("invalid PDF"), 400),
    (RuntimeError("converter failed"), 500),
    (OSError(errno.EIO, "read failed"), 500),
], ids=["document-input", "internal", "io"])
def test_pdf_conversion_failure_response(
    pdf_sources, temporary_inputs, conversion_client, monkeypatch, error, status,
):
    def fail(*_args, **_kwargs):
        raise error
    monkeypatch.setattr(_document_readers, "read_document", fail)
    response = post_pdf(conversion_client, pdf_sources["small"])
    assert response.status_code == status
    if status == 400:
        assert response.json() == {"detail": "invalid PDF"}
    else:
        assert response.text == "Internal Server Error"
    assert temporary_inputs and all(not path.exists() for path in temporary_inputs)


@pytest.mark.parametrize("stage", ["temporary-file", "preview"])
def test_pdf_non_document_value_error_stays_internal(
    pdf_sources, temporary_inputs, conversion_client, monkeypatch, stage,
):
    def fail(*_args, **_kwargs):
        raise ValueError("internal failure")
    if stage == "temporary-file":
        original_open = Path.open
        def open_path(path, *args, **kwargs):
            if path.name == "document.pdf":
                fail()
            return original_open(path, *args, **kwargs)
        monkeypatch.setattr(Path, "open", open_path)
    else:
        monkeypatch.setattr(_document_readers, "read_document", lambda *_a, **_kw: ("", {}))
        monkeypatch.setattr(_artifact_helpers, "render_pdf_pages_as_data_urls", fail)
    response = post_pdf(conversion_client, pdf_sources["small"])
    assert response.status_code == 500
    assert response.text == "Internal Server Error"
    assert temporary_inputs and all(not path.exists() for path in temporary_inputs)


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["hash", "short", "extra", "cancel", "disconnect"])
async def test_pdf_failed_transfer_cleans_temporary_input(tmp_path, temporary_inputs, monkeypatch, failure):
    path = tmp_path / "input.pdf"
    path.write_bytes(b"x" * (128 * 1024))
    headers = {}
    if failure == "hash":
        headers["x-runner-content-sha256"] = "0" * 64
    elif failure in {"short", "extra"}:
        headers["content-length"] = str(path.stat().st_size + (1 if failure == "short" else -1))
    request, source = pdf_request(path, headers=headers, fault=failure)
    monkeypatch.setattr(_document_readers, "read_document", lambda *_a, **_kw: pytest.fail("incomplete PDF was converted"))
    expected = {"cancel": asyncio.CancelledError, "disconnect": ClientDisconnect}.get(failure, HTTPException)
    try:
        with pytest.raises(expected):
            await internal_runner.convert_rich_file(request, engine=ENGINE)
    finally:
        source.close()
    assert temporary_inputs and all(not path.exists() for path in temporary_inputs)


@pytest.mark.asyncio
async def test_pdf_cancel_during_conversion_waits_for_file_owner(tmp_path, temporary_inputs, monkeypatch):
    path = tmp_path / "input.pdf"
    path.write_bytes(b"pdf")
    entered, release = threading.Event(), threading.Event()
    converter_paths = []

    def convert(path, **_kw):
        converter_paths.append(path)
        entered.set()
        assert release.wait(5), "test did not release converter"
        assert path.read_bytes() == b"pdf"
        return "text", {}

    monkeypatch.setattr(_document_readers, "read_document", convert)
    request, source = pdf_request(path)
    task = asyncio.create_task(internal_runner.convert_rich_file(request, engine=ENGINE))
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        assert converter_paths[0].exists()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        release.set()
        source.close()
    assert all(not path.exists() for path in temporary_inputs)


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["write", "convert"])
async def test_pdf_io_and_conversion_errors_clean_input(tmp_path, temporary_inputs, monkeypatch, stage):
    path = tmp_path / "input.pdf"
    path.write_bytes(b"pdf")
    request, source = pdf_request(path)
    if stage == "convert":
        def fail(*_args, **_kwargs):
            raise ValueError("invalid PDF")
        monkeypatch.setattr(_document_readers, "read_document", fail)
    else:
        original = Path.open
        class FailingOutput:
            def __init__(self, file):
                self.file = file
            def __enter__(self):
                return self
            def __exit__(self, *_args):
                self.file.close()
            def write(self, _data):
                raise OSError(errno.ENOSPC, "disk full")
            def close(self):
                self.file.close()
        def open_path(p, *args, **kwargs):
            file = original(p, *args, **kwargs)
            return FailingOutput(file) if p.name == "document.pdf" else file
        monkeypatch.setattr(Path, "open", open_path)
    try:
        with pytest.raises(HTTPException) as caught:
            await internal_runner.convert_rich_file(request, engine=ENGINE)
        if stage == "write":
            assert caught.value.status_code == 507
        else:
            assert caught.value.status_code == 400
            assert caught.value.detail == "invalid PDF"
    finally:
        source.close()
    assert temporary_inputs and all(not path.exists() for path in temporary_inputs)


@pytest.mark.asyncio
@pytest.mark.parametrize("headers", [
    {"content-length": "bad"}, {"content-length": "-1"},
    {"x-runner-content-sha256": ""}, {"x-runner-content-sha256": "z" * 64},
    {"x-runner-user-id": "someone-else"},
])
async def test_pdf_invalid_input_and_ownership_fail_before_temp_creation(tmp_path, temporary_inputs, headers):
    path = tmp_path / "input.pdf"
    path.write_bytes(b"pdf")
    request, source = pdf_request(path, headers=headers)
    try:
        with pytest.raises(HTTPException):
            await internal_runner.convert_rich_file(request, engine=ENGINE)
    finally:
        source.close()
    assert not temporary_inputs


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["create", "write"])
async def test_pdf_cancel_during_input_io_preserves_cleanup_owner(tmp_path, temporary_inputs, monkeypatch, stage):
    path = tmp_path / "input.pdf"
    path.write_bytes(b"pdf")
    request, source = pdf_request(path)
    entered, release = threading.Event(), threading.Event()
    if stage == "create":
        original = tempfile.TemporaryDirectory
        def create(*args, **kwargs):
            entered.set()
            assert release.wait(5)
            return original(*args, **kwargs)
        monkeypatch.setattr(internal_runner.tempfile, "TemporaryDirectory", create)
    else:
        original_open = Path.open
        class SlowOutput:
            def __init__(self, file):
                self.file = file
            def __enter__(self):
                return self
            def __exit__(self, *_args):
                self.file.close()
            def write(self, data):
                entered.set()
                assert release.wait(5)
                return self.file.write(data)
            def close(self):
                self.file.close()
        def open_path(p, *args, **kwargs):
            file = original_open(p, *args, **kwargs)
            return SlowOutput(file) if p.name == "document.pdf" else file
        monkeypatch.setattr(Path, "open", open_path)
    task = asyncio.create_task(internal_runner.convert_rich_file(request, engine=ENGINE))
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        release.set()
        source.close()
    assert temporary_inputs and all(not path.exists() for path in temporary_inputs)
