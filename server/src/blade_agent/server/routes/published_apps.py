"""Published app REST routes."""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_current_user_id, get_publish_service
from blade_agent.services.app_publish import PublishError, PublishService

router = APIRouter(prefix="/api/published-apps", tags=["published-apps"])
logger = logging.getLogger(__name__)


class PublishRequest(BaseModel):
    session_id: str
    app_dir: str | None = None
    working_dir: str | None = None


def _http_error(exc: PublishError) -> HTTPException:
    message = str(exc)
    status_code = 403 if "无权" in message else 400
    if "不存在" in message or "尚未发布" in message:
        status_code = 404
    return HTTPException(status_code=status_code, detail=message)


def _unexpected_error(action: str, exc: Exception) -> HTTPException:
    logger.exception("published app %s failed", action)
    message = str(exc).strip() or exc.__class__.__name__
    return HTTPException(status_code=500, detail=f"{action}失败：{message}")


@router.post("")
async def publish_app(
    body: PublishRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.publish(
            session_id=body.session_id,
            user_id=auth.user_id,
            username=auth.username,
            app_dir=body.app_dir,
            working_dir=body.working_dir,
        )
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("发布应用", exc) from exc


@router.get("")
async def list_apps(
    user_id: str = Depends(get_current_user_id),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return {"items": await service.list_apps(user_id=user_id)}
    except Exception as exc:
        raise _unexpected_error("获取已发布应用列表", exc) from exc


@router.get("/online-summary")
async def get_online_summary(
    auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.get_deploy_online_summary(username=auth.username)
    except Exception as exc:
        raise _unexpected_error("获取上线服务统计", exc) from exc


@router.get("/{session_id}")
async def get_app(
    session_id: str,
    app_name: str | None = None,
    user_id: str = Depends(get_current_user_id),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.get_app(session_id=session_id, user_id=user_id, app_name=app_name)
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("获取应用发布状态", exc) from exc


@router.get("/{session_id}/logs")
async def get_app_logs(
    session_id: str,
    tail: int = 100,
    app_name: str | None = None,
    user_id: str = Depends(get_current_user_id),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.get_logs(session_id=session_id, user_id=user_id, app_name=app_name, tail=tail)
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("获取应用日志", exc) from exc


@router.delete("/{session_id}")
async def unpublish_app(
    session_id: str,
    app_name: str | None = None,
    auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.unpublish(
            session_id=session_id, user_id=auth.user_id, username=auth.username, app_name=app_name,
        )
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("下线应用", exc) from exc
