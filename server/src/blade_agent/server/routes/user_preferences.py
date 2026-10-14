"""Retired BA cloud-computer lifecycle routes.

Blade OS calls BSS for user reset, restart, and upgrade operations. Keeping
these endpoints as 410 responses gives older clients a clear migration path
without retaining any BA-to-Docker lifecycle code.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException

from blade_agent.server import deps

router = APIRouter(tags=["user-preferences"])


def _managed_by_os() -> None:
    raise HTTPException(410, "云电脑维护由 Blade OS 的沙盒管理统一操作")


@router.post("/api/users/me/reset-computer", status_code=410)
async def reset_my_computer(
    _user_id: str = Depends(deps.get_current_user_id),
) -> None:
    _managed_by_os()


@router.post("/api/users/me/restart-sandbox", status_code=410)
async def restart_my_sandbox(
    _user_id: str = Depends(deps.get_current_user_id),
) -> None:
    _managed_by_os()


@router.get("/api/users/me/computer-upgrade", status_code=410)
async def get_my_computer_upgrade_status(
    _user_id: str = Depends(deps.get_current_user_id),
) -> None:
    _managed_by_os()


@router.post("/api/users/me/upgrade-computer", status_code=410)
async def upgrade_my_computer(
    _user_id: str = Depends(deps.get_current_user_id),
) -> None:
    _managed_by_os()
