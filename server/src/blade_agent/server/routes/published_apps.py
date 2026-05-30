"""Published app REST routes."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from blade_agent.server.deps import get_current_user_id, get_publish_service
from blade_agent.services.app_publish import PublishError, PublishService

router = APIRouter(prefix="/api/published-apps", tags=["published-apps"])


class PublishRequest(BaseModel):
    session_id: str
    working_dir: str | None = None


def _http_error(exc: PublishError) -> HTTPException:
    message = str(exc)
    status_code = 403 if "无权" in message else 400
    if "不存在" in message or "尚未发布" in message:
        status_code = 404
    return HTTPException(status_code=status_code, detail=message)


@router.post("")
async def publish_app(
    body: PublishRequest,
    user_id: str = Depends(get_current_user_id),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.publish(
            session_id=body.session_id,
            user_id=user_id,
            working_dir=body.working_dir,
        )
    except PublishError as exc:
        raise _http_error(exc) from exc


@router.get("")
async def list_apps(
    user_id: str = Depends(get_current_user_id),
    service: PublishService = Depends(get_publish_service),
):
    return {"items": await service.list_apps(user_id=user_id)}


@router.get("/{session_id}")
async def get_app(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.get_app(session_id=session_id, user_id=user_id)
    except PublishError as exc:
        raise _http_error(exc) from exc


@router.delete("/{session_id}")
async def unpublish_app(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.unpublish(session_id=session_id, user_id=user_id)
    except PublishError as exc:
        raise _http_error(exc) from exc
