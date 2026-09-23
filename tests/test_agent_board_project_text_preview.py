"""Project editor previews stay within the file-size boundary."""

import base64
import binascii
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from blade_agent.server.routes.agent_board_git import (
    _PROJECT_TEXT_PREVIEW_MAX_BYTES,
    _encode_project_text,
    _read_project_text,
)
from blade_agent.server.routes import _session_daemon_files


def test_project_text_preview_size_and_utf8_boundary(tmp_path: Path) -> None:
    path = tmp_path / "notes.txt"
    path.write_bytes(b"a" * _PROJECT_TEXT_PREVIEW_MAX_BYTES)
    assert len(_read_project_text(path)) == _PROJECT_TEXT_PREVIEW_MAX_BYTES

    path.write_bytes(b"a" * (_PROJECT_TEXT_PREVIEW_MAX_BYTES + 1))
    with pytest.raises(HTTPException) as too_large:
        _read_project_text(path)
    assert too_large.value.status_code == 413

    path.write_bytes(b"\xff")
    with pytest.raises(UnicodeDecodeError):
        _read_project_text(path)


@pytest.mark.asyncio
async def test_daemon_preview_rejects_large_file_before_read(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str] = []

    async def request(_runtime: object, method: str, _args: dict[str, str]) -> dict:
        calls.append(method)
        return {
            "exists": True,
            "is_dir": False,
            "size": _PROJECT_TEXT_PREVIEW_MAX_BYTES + 1,
        }

    monkeypatch.setattr(_session_daemon_files, "daemon_request", request)
    with pytest.raises(HTTPException) as too_large:
        await _session_daemon_files.read_daemon_file(
            SimpleNamespace(),
            root="/project",
            path="/project/notes.txt",
            max_size=_PROJECT_TEXT_PREVIEW_MAX_BYTES,
        )
    assert too_large.value.status_code == 413
    assert calls == ["path_info"]


@pytest.mark.asyncio
async def test_daemon_base64_decode_across_chunks() -> None:
    content = b"abc\xff" * 200_000
    encoded = base64.b64encode(content).decode("ascii")
    assert await _session_daemon_files._decode_daemon_base64(encoded) == content


@pytest.mark.asyncio
async def test_daemon_base64_rejects_padding_before_final_chunk() -> None:
    chunk_size = _session_daemon_files._BASE64_DECODE_CHUNK_SIZE
    malformed = "A" * (chunk_size - 4) + "YQ==" + "Yg=="
    with pytest.raises(binascii.Error):
        await _session_daemon_files._decode_daemon_base64(malformed)


@pytest.mark.asyncio
async def test_project_text_save_size_boundary() -> None:
    assert (
        len(await _encode_project_text("a" * _PROJECT_TEXT_PREVIEW_MAX_BYTES))
        == _PROJECT_TEXT_PREVIEW_MAX_BYTES
    )
    with pytest.raises(HTTPException) as too_many_chars:
        await _encode_project_text("a" * (_PROJECT_TEXT_PREVIEW_MAX_BYTES + 1))
    assert too_many_chars.value.status_code == 413
    with pytest.raises(HTTPException) as too_many_bytes:
        await _encode_project_text("界" * (_PROJECT_TEXT_PREVIEW_MAX_BYTES // 2))
    assert too_many_bytes.value.status_code == 413
