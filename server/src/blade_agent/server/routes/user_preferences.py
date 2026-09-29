"""Sandbox lifecycle routes for the current user.

The preference routes that used to live here are served by the Go gateway; see
``go_schema.user_settings_router`` for their declarations. What is left are the
four routes that drive a user's sandbox through ``engine``, which belongs to the
sandbox migration stage.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from blade_agent.server import deps

router = APIRouter(tags=["user-preferences"])


class ResetComputerResponse(BaseModel):
    removed_containers: int
    removed_volume: bool
    cleared_memo: int


class RestartSandboxResponse(BaseModel):
    removed_containers: int
    cleared_memo: int


class ComputerUpgradeStatusResponse(BaseModel):
    upgrade_available: bool
    reason: str
    current_version: str | None
    target_version: str | None


class UpgradeComputerResponse(BaseModel):
    removed_containers: int
    removed_volume: bool
    cleared_memo: int


@router.post("/api/users/me/reset-computer")
async def reset_my_computer(
    user_id: str = Depends(deps.get_current_user_id),
    engine=Depends(deps.get_engine),
) -> ResetComputerResponse:
    result = await engine.reset_user_computer(
        user_id,
        release_port_block=deps.get_sandbox_port_pool().release_user_block,
    )
    if not result.success:
        raise HTTPException(409, result.error_msg or "Reset computer failed")
    return ResetComputerResponse(
        removed_containers=result.removed_containers,
        removed_volume=result.removed_volume,
        cleared_memo=result.cleared_memo,
    )


@router.post("/api/users/me/restart-sandbox")
async def restart_my_sandbox(
    user_id: str = Depends(deps.get_current_user_id),
    engine=Depends(deps.get_engine),
) -> RestartSandboxResponse:
    result = await engine.restart_user_sandbox(user_id)
    if not result.success:
        raise HTTPException(409, result.error_msg or "Restart sandbox failed")
    return RestartSandboxResponse(
        removed_containers=result.removed_containers,
        cleared_memo=result.cleared_memo,
    )


@router.get("/api/users/me/computer-upgrade")
async def get_my_computer_upgrade_status(
    user_id: str = Depends(deps.get_current_user_id),
    engine=Depends(deps.get_engine),
) -> ComputerUpgradeStatusResponse:
    status = await engine.get_computer_upgrade_status(user_id)
    return ComputerUpgradeStatusResponse(**status)


@router.post("/api/users/me/upgrade-computer")
async def upgrade_my_computer(
    user_id: str = Depends(deps.get_current_user_id),
    engine=Depends(deps.get_engine),
) -> UpgradeComputerResponse:
    result = await engine.upgrade_user_computer(user_id)
    if not result.success:
        raise HTTPException(409, result.error_msg or "Upgrade computer failed")
    return UpgradeComputerResponse(
        removed_containers=result.removed_containers,
        removed_volume=result.removed_volume,
        cleared_memo=result.cleared_memo,
    )
