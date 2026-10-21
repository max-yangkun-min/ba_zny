"""Current user's account profile routes for the built-in Web application."""

from __future__ import annotations

import unicodedata
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.exc import SQLAlchemyError

from blade_agent.host.user_profile import UserProfileProvider
from blade_agent.host.questionnaire import Questionnaire
from blade_agent.server import deps
from blade_agent.server.customization import CustomizationSource, CustomizationUnavailable
from blade_agent.server.auth import AuthenticatedUser, UserDB, UserProfileRecord

router = APIRouter(prefix="/api/users/me/profile", tags=["user-profile"])

PROFILE_FIELD_MAX_LENGTH = 200
PROFILE_CHOICE_MAX_ITEMS = 20
_TEXT_PROFILE_FIELDS = ("coding_experience", "result_preference")
_MULTI_PROFILE_FIELDS = ("work_identity", "primary_goal")


class UserProfileResponse(BaseModel):
    questionnaire: dict[str, object] | None = None
    questionnaire_response: dict[str, object] | None = None
    work_identity: list[str] = Field(default_factory=list)
    primary_goal: list[str] = Field(default_factory=list)
    coding_experience: str | None = None
    result_preference: str | None = None
    response_effort: int = 5
    onboarding_handled: bool = False
    updated_at: datetime | None = None


class SaveUserProfileRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    questionnaire_revision: str | None = Field(default=None, max_length=24)
    answers: dict[str, object] | None = Field(default=None, max_length=20)

    work_identity: list[str] = Field(
        default_factory=list, max_length=PROFILE_CHOICE_MAX_ITEMS
    )
    primary_goal: list[str] = Field(
        default_factory=list, max_length=PROFILE_CHOICE_MAX_ITEMS
    )
    coding_experience: str | None = Field(
        default=None, max_length=PROFILE_FIELD_MAX_LENGTH
    )
    result_preference: str | None = Field(
        default=None, max_length=PROFILE_FIELD_MAX_LENGTH
    )
    response_effort: int = Field(default=5, ge=0, le=10)

    @classmethod
    def _normalize_profile_text(cls, value: object) -> object:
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

    @field_validator(*_TEXT_PROFILE_FIELDS, mode="before")
    @classmethod
    def normalize_profile_text(cls, value: object) -> object:
        return cls._normalize_profile_text(value)

    @field_validator(*_MULTI_PROFILE_FIELDS, mode="before")
    @classmethod
    def normalize_profile_choices(cls, value: object) -> object:
        if not isinstance(value, list):
            return value
        if len(value) > PROFILE_CHOICE_MAX_ITEMS:
            raise ValueError("too many profile choices")
        normalized: list[str] = []
        for item in value:
            cleaned = cls._normalize_profile_text(item)
            if cleaned is None:
                continue
            if not isinstance(cleaned, str):
                return value
            if len(cleaned) > PROFILE_FIELD_MAX_LENGTH:
                raise ValueError("profile choice is too long")
            if cleaned not in normalized:
                normalized.append(cleaned)
        return normalized


def _serialize_updated_at(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    # SQLite and PostgreSQL return this TIMESTAMP column without tzinfo even
    # though writes use UTC. Keep the API explicit so browsers do not interpret
    # a UTC value as local time.
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _as_response(
    record: UserProfileRecord, questionnaire: Questionnaire | None = None
) -> UserProfileResponse:
    return UserProfileResponse(
        questionnaire={
            "revision": questionnaire.revision,
            "definition": questionnaire.model_dump(),
        }
        if questionnaire
        else None,
        questionnaire_response=record.questionnaire_response,
        work_identity=record.work_identity,
        primary_goal=record.primary_goal,
        coding_experience=record.coding_experience,
        result_preference=record.result_preference,
        response_effort=record.response_effort,
        onboarding_handled=record.onboarding_handled,
        updated_at=_serialize_updated_at(record.updated_at),
    )


def _profile_write_failed() -> HTTPException:
    # Do not chain the DB exception: SQLAlchemy error text can contain bound
    # profile values when the database rejects a write.
    return HTTPException(503, "资料暂时无法保存，请稍后重试")


def _require_web_user(auth: AuthenticatedUser = Depends(deps.get_current_auth)) -> str:
    if auth.via_api_key:
        raise HTTPException(403, "User profiles are only available in the Web app")
    return auth.user_id


@router.get("")
def get_my_profile(
    user_id: str = Depends(_require_web_user),
    user_db: UserDB = Depends(deps.get_user_db),
    source: CustomizationSource = Depends(deps.get_customization_source),
) -> UserProfileResponse:
    return _as_response(user_db.get_user_profile(user_id), source.questionnaire())


@router.put("")
def save_my_profile(
    body: SaveUserProfileRequest,
    user_id: str = Depends(_require_web_user),
    user_db: UserDB = Depends(deps.get_user_db),
    source: CustomizationSource = Depends(deps.get_customization_source),
    provider: UserProfileProvider = Depends(deps.get_user_profile_provider),
) -> UserProfileResponse:
    try:
        try:
            questionnaire = source.questionnaire(force=True)
        except CustomizationUnavailable:
            raise HTTPException(503, "问卷暂时无法读取，请稍后重试") from None
        if body.answers is not None:
            if questionnaire is None:
                raise HTTPException(409, "问卷已更新，请刷新后重新填写；已保存的资料仍然保留")
            if body.questionnaire_revision != questionnaire.revision:
                raise HTTPException(
                    409, "问卷已更新，请刷新后重新填写；已保存的资料仍然保留"
                )
            try:
                snapshot = questionnaire.snapshot(body.answers)
            except ValueError as exc:
                raise HTTPException(422, "答案与当前问卷不一致，请检查后重试") from exc
            record = user_db.save_questionnaire_response(user_id, snapshot)
        else:
            if questionnaire is not None:
                raise HTTPException(409, "问卷已更新，请刷新后重新填写；已保存的资料仍然保留")
            record = user_db.save_user_profile(
                user_id,
                **body.model_dump(exclude={"answers", "questionnaire_revision"}),
            )
    except SQLAlchemyError:
        raise _profile_write_failed() from None
    provider.invalidate(user_id)
    return _as_response(record, source.questionnaire())


@router.post("/skip")
def skip_my_profile(
    user_id: str = Depends(_require_web_user),
    user_db: UserDB = Depends(deps.get_user_db),
    source: CustomizationSource = Depends(deps.get_customization_source),
) -> UserProfileResponse:
    try:
        record = user_db.skip_user_profile(user_id)
    except SQLAlchemyError:
        raise _profile_write_failed() from None
    return _as_response(record, source.questionnaire())


@router.post("/clear")
def clear_my_profile(
    user_id: str = Depends(_require_web_user),
    user_db: UserDB = Depends(deps.get_user_db),
    source: CustomizationSource = Depends(deps.get_customization_source),
    provider: UserProfileProvider = Depends(deps.get_user_profile_provider),
) -> UserProfileResponse:
    try:
        record = user_db.clear_user_profile(user_id)
    except SQLAlchemyError:
        raise _profile_write_failed() from None
    provider.invalidate(user_id)
    return _as_response(record, source.questionnaire())
