"""软件工厂应用 → blade-os 应用市场的发布/下架 REST 路由(spec 260723 v4:
软件工厂对话式发布)。

跟 ``blade_os_deploy``(把服务"上线",让它有一个可访问的地址)是两个不同的
动作:这里管的是把已经上线的服务额外"发布到应用市场"(让其他用户能发现、
安装),对应 blade-os 的 ``/api/v1/market/listings``。沙盒本身从不接触
blade-os 的 service token——跟 ``blade_os_deploy`` 一样,由 server 端持有的
``BLADE_OS_SERVICE_TOKEN`` 代为转发。
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel, Field

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_publish_service
from blade_agent.services.app_publish import (
    BladeOsDeployNotFoundError,
    BladeOsUnreachableError,
    BladeOsUpstreamError,
    PublishError,
    PublishProjectRequiredError,
    PublishService,
)

router = APIRouter(prefix="/api/market-publish", tags=["market-publish"])
logger = logging.getLogger(__name__)

# 截图由会话沙盒上传，仍必须在 Agent 这一跳限制大小：不能先把任意大的
# multipart 文件读进进程内存，再依赖下游 Blade OS 拒绝。与 Blade OS 的市场
# 截图限制保持一致，但这里只读取上限加一个字节，以便尽早拒绝大文件。
_SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024
_SCREENSHOT_ALLOWED_MIME = {"image/png", "image/jpeg", "image/webp"}


class MarketPublishRequest(BaseModel):
    session_id: str
    summary: str = Field(..., min_length=1, max_length=200)
    description: str = Field(..., min_length=1, max_length=20000)
    category: str = Field(..., min_length=1, max_length=32)
    tags: list[str] = Field(default_factory=list, max_length=10)
    name: str | None = Field(default=None, max_length=64)


def _http_error(exc: PublishError) -> HTTPException:
    # 三态区分放在字符串匹配之前:网络抖动/blade-os 自身问题不该跟"真的没有
    # 部署记录"用同一个 404,那会诱导 agent 把连不上误判成部署失败去重新 up。
    if isinstance(exc, BladeOsUnreachableError):
        return HTTPException(status_code=503, detail=str(exc))
    if isinstance(exc, BladeOsUpstreamError):
        return HTTPException(status_code=502, detail=str(exc))
    if isinstance(exc, PublishProjectRequiredError):
        return HTTPException(status_code=422, detail=str(exc))
    if isinstance(exc, BladeOsDeployNotFoundError):
        return HTTPException(status_code=404, detail=str(exc))
    message = str(exc)
    status_code = 403 if "无权" in message else 400
    if "不存在" in message or "尚未部署" in message or "未找到" in message or "尚未发布" in message:
        status_code = 404
    return HTTPException(status_code=status_code, detail=message)


def _unexpected_error(action: str, exc: Exception) -> HTTPException:
    logger.exception("market-publish %s failed", action)
    message = str(exc).strip() or exc.__class__.__name__
    return HTTPException(status_code=500, detail=f"{action}失败：{message}")


@router.get("/listings")
async def list_market_listings(
    q: str = "",
    category: str = "",
    sort: str = "recent",
    limit: int = 60,
    _auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    """市场目录只读浏览（导航「应用市场」页签）。必须写在 ``/{session_id}``
    之前，理由同 ``/categories``。"""
    try:
        return await service.list_market_listings(
            q=q[:64], category=category[:32], sort=sort, limit=min(max(limit, 1), 200)
        )
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("获取市场应用", exc) from exc


@router.get("/listings/{listing_id}/access")
async def get_market_listing_access(
    listing_id: str,
    _auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.get_market_listing_access(listing_id)
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("获取应用地址", exc) from exc


@router.get("/categories")
async def get_market_categories(
    _auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    """路由必须写在 ``/{session_id}`` 之前——不然 "categories" 会被当成
    session_id 吃掉。"""
    try:
        return await service.get_market_categories()
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("获取市场分类", exc) from exc


@router.post("")
async def publish_to_market(
    body: MarketPublishRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.publish_to_market(
            session_id=body.session_id,
            user_id=auth.user_id,
            summary=body.summary,
            description=body.description,
            category=body.category,
            tags=body.tags,
            name=body.name,
            username=auth.username,
        )
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("发布到应用市场", exc) from exc


@router.get("/{session_id}")
async def get_market_status(
    session_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.get_market_status(session_id=session_id, user_id=auth.user_id)
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("查询应用市场发布状态", exc) from exc


@router.delete("/{session_id}")
async def unpublish_from_market(
    session_id: str,
    reason: str | None = None,
    auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.unpublish_from_market(
            session_id=session_id,
            user_id=auth.user_id,
            username=auth.username,
            reason=reason,
        )
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("从应用市场下架", exc) from exc


@router.post("/{session_id}/screenshots")
async def upload_market_screenshot(
    session_id: str,
    file: UploadFile = File(...),
    auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    """给已发布的市场条目传一张截图——沙盒里用 chrome-cli 对着 verify_url 现拍
    一张再传上来(publish skill 的标准流程一环),不是真人手动挑图。"""
    try:
        mime = (file.content_type or "").split(";", 1)[0].strip().lower()
        if mime not in _SCREENSHOT_ALLOWED_MIME:
            raise HTTPException(status_code=422, detail="截图仅支持 PNG、JPEG 或 WebP")
        image = await file.read(_SCREENSHOT_MAX_BYTES + 1)
        if len(image) > _SCREENSHOT_MAX_BYTES:
            raise HTTPException(status_code=413, detail="截图不能超过 5MB")
        return await service.upload_market_screenshot(
            session_id=session_id,
            user_id=auth.user_id,
            image=image,
            filename=file.filename or "screenshot.png",
            mime=mime,
            username=auth.username,
        )
    except PublishError as exc:
        raise _http_error(exc) from exc
    except HTTPException:
        raise
    except Exception as exc:
        raise _unexpected_error("上传市场截图", exc) from exc
