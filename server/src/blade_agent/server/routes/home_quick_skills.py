"""Personal skill shortcuts shown on the chat home page."""

import json
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator

from blade_agent.server import deps
from blade_agent.server.auth import UserDB

router = APIRouter(tags=["home-quick-skills"])
PERSONAL_KEY = "home.quick_skills.personal"
SkillID = Annotated[str, Field(strict=True, min_length=1, max_length=256)]


class QuickSkillSelection(BaseModel):
    skill_ids: list[SkillID] | None = Field(max_length=12)

    @field_validator("skill_ids")
    @classmethod
    def validate_ids(cls, value: list[str] | None) -> list[str] | None:
        if value is not None and (len(set(value)) != len(value) or any(id.strip() != id for id in value)):
            raise ValueError("技能编号无效或重复")
        return value


class PersonalQuickSkills(BaseModel):
    personal: list[str] | None


@router.get("/api/home/quick-skills")
def read_home_quick_skills(
    user_id: str = Depends(deps.get_current_user_id),
    user_db: UserDB = Depends(deps.get_user_db),
) -> PersonalQuickSkills:
    raw = user_db.get_preference(user_id, PERSONAL_KEY)
    try:
        selection = QuickSkillSelection(skill_ids=json.loads(raw) if raw is not None else None)
    except ValueError as exc:
        raise HTTPException(503, "常用技能配置暂不可用，请重新保存配置") from exc
    return PersonalQuickSkills(personal=selection.skill_ids)


@router.put("/api/home/quick-skills")
def save_home_quick_skills(
    payload: QuickSkillSelection,
    user_id: str = Depends(deps.get_current_user_id),
    user_db: UserDB = Depends(deps.get_user_db),
) -> PersonalQuickSkills:
    user_db.set_preference(user_id, PERSONAL_KEY, json.dumps(payload.skill_ids))
    return PersonalQuickSkills(personal=payload.skill_ids)
