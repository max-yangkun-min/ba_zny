"""Project editor previews stay within the file-size boundary."""

from pathlib import Path

import pytest
from fastapi import HTTPException

from blade_agent.server.routes.agent_board_git import (
    _PROJECT_TEXT_PREVIEW_MAX_BYTES,
    _encode_project_text,
    _read_project_text,
)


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
