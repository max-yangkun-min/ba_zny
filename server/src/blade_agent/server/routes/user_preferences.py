"""User preference routes."""

from __future__ import annotations

import threading

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from blade_agent.server import deps
from blade_agent.server.auth import UserDB
from blade_agent.host.orchestrator.tool_registry_setup import USER_HIDDEN_TODO_TOOL

router = APIRouter(tags=["user-preferences"])
_preference_update_lock = threading.Lock()

PERSISTENT_DEFAULT_KEY = "sandbox.persistent_default"


class UserPreferenceValue(BaseModel):
    value: str | None


class SetUserPreferenceRequest(BaseModel):
    value: str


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


@router.get("/api/user/preferences/{key}")
def get_user_preference(
    key: str,
    user_id: str = Depends(deps.get_current_user_id),
    user_db: UserDB = Depends(deps.get_user_db),
) -> UserPreferenceValue:
    return UserPreferenceValue(value=user_db.get_preference(user_id, key))


@router.put("/api/user/preferences/{key}")
def set_user_preference(
    key: str,
    body: SetUserPreferenceRequest,
    user_id: str = Depends(deps.get_current_user_id),
    user_db: UserDB = Depends(deps.get_user_db),
) -> UserPreferenceValue:
    with _preference_update_lock:
        user_db.set_preference(user_id, key, body.value)
        if key == "ui.hide_todo":
            # Keep the model's tool list in sync with the UI preference. This is
            # deliberately applied to existing sessions as well as future turns.
            engine = deps.get_engine()
            engine.session_manager.update_user_tool_disabled(
                user_id,
                USER_HIDDEN_TODO_TOOL,
                body.value == "true",
            )
    return UserPreferenceValue(value=body.value)


@router.get("/api/users/me/preferences/sandbox.persistent_default")
def get_persistent_default_preference(
    user_id: str = Depends(deps.get_current_user_id),
    user_db: UserDB = Depends(deps.get_user_db),
) -> UserPreferenceValue:
    value = user_db.get_preference(user_id, PERSISTENT_DEFAULT_KEY)
    return UserPreferenceValue(value=value if value in {"true", "false"} else "false")


@router.put("/api/users/me/preferences/sandbox.persistent_default")
def set_persistent_default_preference(
    body: SetUserPreferenceRequest,
    user_id: str = Depends(deps.get_current_user_id),
    user_db: UserDB = Depends(deps.get_user_db),
) -> UserPreferenceValue:
    value = "true" if body.value == "true" else "false"
    user_db.set_preference(user_id, PERSISTENT_DEFAULT_KEY, value)
    return UserPreferenceValue(value=value)


@router.post("/api/users/me/reset-computer")
async def reset_my_computer(
    user_id: str = Depends(deps.get_current_user_id),
    engine=Depends(deps.get_engine),
) -> ResetComputerResponse:
    result = await engine.reset_user_computer(user_id)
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
