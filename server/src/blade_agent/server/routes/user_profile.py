"""Current user's account profile routes for the built-in Web application."""

from __future__ import annotations

import unicodedata
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.exc import SQLAlchemyError

from blade_agent.host.user_profile import UserProfileProvider
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser, UserDB, UserProfileRecord

router = APIRouter(prefix="/api/users/me/profile", tags=["user-profile"])

PROFILE_FIELD_MAX_LENGTH = 200
_PROFILE_FIELDS = (
    "work_identity",
    "primary_goal",
    "coding_experience",
    "result_preference",
)


class UserProfileResponse(BaseModel):
    work_identity: str | None = None
    primary_goal: str | None = None
    coding_experience: str | None = None
    result_preference: str | None = None
    onboarding_handled: bool = False
    updated_at: datetime | None = None


class SaveUserProfileRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    work_identity: str | None = Field(default=None, max_length=PROFILE_FIELD_MAX_LENGTH)
    primary_goal: str | None = Field(default=None, max_length=PROFILE_FIELD_MAX_LENGTH)
    coding_experience: str | None = Field(
        default=None, max_length=PROFILE_FIELD_MAX_LENGTH
    )
    result_preference: str | None = Field(
        default=None, max_length=PROFILE_FIELD_MAX_LENGTH
    )

    @field_validator(*_PROFILE_FIELDS, mode="before")
    @classmethod
    def normalize_profile_text(cls, value: object) -> object:
        if not isinstance(value, str):
            return value
        normalized = value.strip()
        if any(
            unicodedata.category(char) in {"Cc", "Cf", "Zl", "Zp"}
            for char in normalized
        ):
            raise ValueError(
                "profile fields must not contain control or formatting characters"
            )
        return normalized or None


def _serialize_updated_at(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    # SQLite and PostgreSQL return this TIMESTAMP column without tzinfo even
    # though writes use UTC. Keep the API explicit so browsers do not interpret
    # a UTC value as local time.
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _as_response(record: UserProfileRecord) -> UserProfileResponse:
    return UserProfileResponse(
        work_identity=record.work_identity,
        primary_goal=record.primary_goal,
        coding_experience=record.coding_experience,
        result_preference=record.result_preference,
        onboarding_handled=record.onboarding_handled,
        updated_at=_serialize_updated_at(record.updated_at),
    )


def _profile_write_failed() -> HTTPException:
    # Do not chain the DB exception: SQLAlchemy error text can contain bound
    # profile values when the database rejects a write.
    return HTTPException(503, "资料暂时无法保存，请稍后重试")


def _require_web_user(auth: AuthenticatedUser = Depends(deps.get_current_auth)) -> str:
    # Sandboxes authenticate with a user PAT. Profiles are private Web settings,
    # so a PAT must not turn project code into a profile read/write capability.
    if auth.via_api_key:
        raise HTTPException(403, "User profiles are only available in the Web app")
    return auth.user_id


@router.get("")
def get_my_profile(
    user_id: str = Depends(_require_web_user),
    user_db: UserDB = Depends(deps.get_user_db),
) -> UserProfileResponse:
    return _as_response(user_db.get_user_profile(user_id))


@router.put("")
def save_my_profile(
    body: SaveUserProfileRequest,
    user_id: str = Depends(_require_web_user),
    user_db: UserDB = Depends(deps.get_user_db),
    provider: UserProfileProvider = Depends(deps.get_user_profile_provider),
) -> UserProfileResponse:
    try:
        record = user_db.save_user_profile(user_id, **body.model_dump())
    except SQLAlchemyError:
        raise _profile_write_failed() from None
    provider.invalidate(user_id)
    return _as_response(record)


@router.post("/skip")
def skip_my_profile(
    user_id: str = Depends(_require_web_user),
    user_db: UserDB = Depends(deps.get_user_db),
) -> UserProfileResponse:
    try:
        record = user_db.skip_user_profile(user_id)
    except SQLAlchemyError:
        raise _profile_write_failed() from None
    return _as_response(record)


@router.post("/clear")
def clear_my_profile(
    user_id: str = Depends(_require_web_user),
    user_db: UserDB = Depends(deps.get_user_db),
    provider: UserProfileProvider = Depends(deps.get_user_profile_provider),
) -> UserProfileResponse:
    try:
        record = user_db.clear_user_profile(user_id)
    except SQLAlchemyError:
        raise _profile_write_failed() from None
    provider.invalidate(user_id)
    return _as_response(record)
