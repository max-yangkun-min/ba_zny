"""Admin endpoints for sidebar navigation settings."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.nav_config import MAX_NAV_TABS, NavSettingsStore, NavTabSetting

from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/nav", tags=["admin-nav"])


class NavConfigPayload(BaseModel):
    tabs: list[NavTabSetting] = Field(default_factory=list, max_length=MAX_NAV_TABS)


@router.get("")
def read_nav_config(
    auth: AuthenticatedUser = Depends(_require_admin),
    store: NavSettingsStore = Depends(deps.get_nav_store),
) -> NavConfigPayload:
    del auth
    return NavConfigPayload(tabs=store.load())


@router.put("")
def update_nav_config(
    payload: NavConfigPayload,
    auth: AuthenticatedUser = Depends(_require_admin),
    store: NavSettingsStore = Depends(deps.get_nav_store),
) -> NavConfigPayload:
    del auth
    store.save(payload.tabs)
    return NavConfigPayload(tabs=store.load())
