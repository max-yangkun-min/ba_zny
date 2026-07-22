"""Session asset upload routes."""

from __future__ import annotations

from collections.abc import Awaitable, Callable

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.routing import APIRoute
from pydantic import BaseModel
from starlette.responses import Response
from starlette.types import Message

from blade_agent.host.session_asset_store import SessionAssetError
from blade_agent.host.skills import SessionSkillFile
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_engine

MAX_SOLUTION_REQUEST_BYTES = 100 * 1024 * 1024


def _bounded_request(request: Request) -> Request:
    content_length = request.headers.get("content-length")
    if content_length is not None:
        try:
            if int(content_length) > MAX_SOLUTION_REQUEST_BYTES:
                raise HTTPException(
                    status_code=413, detail="Solution request is too large"
                )
        except ValueError:
            pass

    received = 0

    async def limited_receive() -> Message:
        nonlocal received
        message = await request.receive()
        if message["type"] == "http.request":
            received += len(message.get("body", b""))
            if received > MAX_SOLUTION_REQUEST_BYTES:
                raise HTTPException(
                    status_code=413, detail="Solution request is too large"
                )
        return message

    return Request(request.scope, limited_receive)


class LimitedSolutionBodyRoute(APIRoute):
    def get_route_handler(self) -> Callable[[Request], Awaitable[Response]]:
        original = super().get_route_handler()

        async def limited_handler(request: Request) -> Response:
            return await original(_bounded_request(request))

        return limited_handler


router = APIRouter(
    prefix="/api/session-assets",
    tags=["session-assets"],
    route_class=LimitedSolutionBodyRoute,
)


class UploadSolutionRequest(BaseModel):
    files: list[SessionSkillFile]


class UploadSolutionResponse(BaseModel):
    asset_id: str
    solution_id: str
    roles: list[str]
    expires_at: str


class DeleteSolutionResponse(BaseModel):
    deleted: bool


@router.post("/solutions")
async def upload_solution_asset(
    body: UploadSolutionRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> UploadSolutionResponse:
    """Upload declarative UTF-8 solution files as a temporary session asset."""
    try:
        metadata = await get_engine().session_asset_store.upload_solution_files(
            auth.user_id,
            [(item.path, item.content) for item in body.files],
        )
    except SessionAssetError as exc:
        raise HTTPException(getattr(exc, "status_code", 400), str(exc)) from exc

    return UploadSolutionResponse(
        asset_id=metadata.asset_id,
        solution_id=metadata.solution_id,
        roles=metadata.roles,
        expires_at=metadata.expires_at,
    )


@router.delete("/solutions/{asset_id}")
async def delete_solution_asset(
    asset_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> DeleteSolutionResponse:
    """Release a temporary Solution asset owned by the current user."""
    try:
        deleted = await get_engine().session_asset_store.delete_asset(
            auth.user_id,
            asset_id,
        )
    except SessionAssetError as exc:
        raise HTTPException(getattr(exc, "status_code", 400), str(exc)) from exc
    return DeleteSolutionResponse(deleted=deleted)
