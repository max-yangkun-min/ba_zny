"""Session asset upload routes."""

from __future__ import annotations

from pydantic import BaseModel
from fastapi import APIRouter, Depends, File, HTTPException, UploadFile

from blade_agent.host.session_asset_store import MAX_ZIP_SIZE_BYTES, SessionAssetError
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_engine

router = APIRouter(prefix="/api/session-assets", tags=["session-assets"])
UPLOAD_READ_CHUNK_SIZE = 1024 * 1024


class UploadSolutionResponse(BaseModel):
    asset_id: str
    solution_id: str
    roles: list[str]
    expires_at: str


@router.post("/solutions")
async def upload_solution_asset(
    file: UploadFile = File(...),
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> UploadSolutionResponse:
    """Upload a solution zip as a temporary session asset."""
    try:
        metadata = await get_engine().session_asset_store.upload_solution(
            auth.user_id,
            await _read_upload_with_limit(file, MAX_ZIP_SIZE_BYTES),
        )
    except SessionAssetError as exc:
        raise HTTPException(getattr(exc, "status_code", 400), str(exc)) from exc

    return UploadSolutionResponse(
        asset_id=metadata.asset_id,
        solution_id=metadata.solution_id,
        roles=metadata.roles,
        expires_at=metadata.expires_at,
    )


async def _read_upload_with_limit(file: UploadFile, max_size: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await file.read(UPLOAD_READ_CHUNK_SIZE)
        if not chunk:
            break
        total += len(chunk)
        if total > max_size:
            raise HTTPException(413, f"solution zip exceeds {max_size} bytes")
        chunks.append(chunk)
    return b"".join(chunks)
