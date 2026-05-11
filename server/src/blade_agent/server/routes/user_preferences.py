"""User preference routes."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from blade_agent.server import deps
from blade_agent.server.auth import UserDB

router = APIRouter(prefix="/api/user/preferences", tags=["user-preferences"])


class UserPreferenceValue(BaseModel):
    value: str | None


class SetUserPreferenceRequest(BaseModel):
    value: str


@router.get("/{key}")
def get_user_preference(
    key: str,
    user_id: str = Depends(deps.get_current_user_id),
    user_db: UserDB = Depends(deps.get_user_db),
) -> UserPreferenceValue:
    return UserPreferenceValue(value=user_db.get_preference(user_id, key))


@router.put("/{key}")
def set_user_preference(
    key: str,
    body: SetUserPreferenceRequest,
    user_id: str = Depends(deps.get_current_user_id),
    user_db: UserDB = Depends(deps.get_user_db),
) -> UserPreferenceValue:
    user_db.set_preference(user_id, key, body.value)
    return UserPreferenceValue(value=body.value)
