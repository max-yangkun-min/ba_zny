"""Admin endpoints for the site-wide notice bar."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.site_notice_config import (
    MAX_NOTICE_BODY,
    MAX_NOTICE_TITLE,
    SiteNoticeSettings,
    SiteNoticeSettingsStore,
)

from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/site-notice", tags=["admin-site-notice"])


class SiteNoticeResponse(BaseModel):
    #: 通知条是否对用户展示。内容为空时即使请求里写了 true 也是 false。
    enabled: bool
    title: str
    body: str
    #: 这次通知的标识；改了内容就会变，用户据此判断"看的是不是同一条"。
    notice_id: str


class SiteNoticeInput(BaseModel):
    enabled: bool = False
    title: str = Field(default="", max_length=MAX_NOTICE_TITLE)
    body: str = Field(default="", max_length=MAX_NOTICE_BODY)


def _to_response(settings: SiteNoticeSettings) -> SiteNoticeResponse:
    return SiteNoticeResponse(
        enabled=settings.enabled,
        title=settings.title,
        body=settings.body,
        notice_id=settings.notice_id,
    )


@router.get("")
def read_site_notice(
    auth: AuthenticatedUser = Depends(_require_admin),
    store: SiteNoticeSettingsStore = Depends(deps.get_site_notice_store),
) -> SiteNoticeResponse:
    del auth
    return _to_response(store.load())


@router.put("")
def update_site_notice(
    payload: SiteNoticeInput,
    auth: AuthenticatedUser = Depends(_require_admin),
    store: SiteNoticeSettingsStore = Depends(deps.get_site_notice_store),
) -> SiteNoticeResponse:
    del auth
    saved = store.save(
        SiteNoticeSettings(
            enabled=payload.enabled,
            title=payload.title,
            body=payload.body,
        )
    )
    return _to_response(saved)
