from __future__ import annotations

from io import BytesIO

import pytest
from fastapi import HTTPException, UploadFile

from blade_agent.server.routes.session_assets import _read_upload_with_limit


@pytest.mark.asyncio
async def test_read_upload_with_limit_rejects_oversized_upload() -> None:
    upload = UploadFile(filename="solution.zip", file=BytesIO(b"abcdef"))

    with pytest.raises(HTTPException) as exc_info:
        await _read_upload_with_limit(upload, 5)

    assert exc_info.value.status_code == 413


@pytest.mark.asyncio
async def test_read_upload_with_limit_returns_upload_bytes() -> None:
    upload = UploadFile(filename="solution.zip", file=BytesIO(b"abc"))

    assert await _read_upload_with_limit(upload, 5) == b"abc"
