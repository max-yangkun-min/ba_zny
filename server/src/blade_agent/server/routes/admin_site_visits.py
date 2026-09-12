"""Admin endpoints for the site visits display switch."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.site_visits_config import (
    SiteVisitsSettings,
    SiteVisitsSettingsStore,
)

from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/site-visits", tags=["admin-site-visits"])


class SiteVisitsResponse(BaseModel):
    #: Chat 顶部统计条是否展示。访问记录始终开启，不受这个值影响。
    visible: bool


class SiteVisitsInput(BaseModel):
    #: true = 展示统计条；false（默认）= 只记录不展示。
    visible: bool


def _to_response(settings: SiteVisitsSettings) -> SiteVisitsResponse:
    return SiteVisitsResponse(visible=settings.visible)


@router.get("")
def read_site_visits(
    auth: AuthenticatedUser = Depends(_require_admin),
    store: SiteVisitsSettingsStore = Depends(deps.get_site_visits_store),
) -> SiteVisitsResponse:
    del auth
    return _to_response(store.load())


@router.put("")
def update_site_visits(
    payload: SiteVisitsInput,
    auth: AuthenticatedUser = Depends(_require_admin),
    store: SiteVisitsSettingsStore = Depends(deps.get_site_visits_store),
) -> SiteVisitsResponse:
    del auth
    settings = SiteVisitsSettings(visible=payload.visible)
    store.save(settings)
    return _to_response(settings)
