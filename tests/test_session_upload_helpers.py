from __future__ import annotations

from io import BytesIO

import pytest
from starlette.datastructures import UploadFile

from blade_agent.server.routes.sessions_files import _write_upload_to_target


@pytest.mark.asyncio
async def test_write_upload_to_target_replaces_after_temp_file_is_closed(tmp_path) -> None:
    target = tmp_path / "uploaded.txt"
    upload = UploadFile(filename="uploaded.txt", file=BytesIO(b"hello"))

    too_large = await _write_upload_to_target(upload, target, max_size=1024)

    assert too_large is False
    assert target.read_bytes() == b"hello"
    assert not (tmp_path / "uploaded.txt.tmp").exists()
