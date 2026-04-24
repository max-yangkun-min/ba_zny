"""Quick scenarios routes for home cards."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server.deps import get_current_user_id, get_quick_scenario_store

router = APIRouter(prefix="/api/scenarios", tags=["scenarios"])

_DEFAULT_PROMPT_TEMPLATE = 'f"{user_input}"'


class PreviewUrl(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    url: str = Field(..., min_length=1, max_length=2000)


class QuickScenarioResponse(BaseModel):
    id: int
    name: str
    prompt_template: str
    skills: list[str]
    preview_urls: list[PreviewUrl]
    init_script: str
    icon: str
    created_at: str
    updated_at: str


class CreateQuickScenarioRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=64)
    prompt_template: str = Field(default=_DEFAULT_PROMPT_TEMPLATE, min_length=1, max_length=2000)
    skills: list[str] = Field(default_factory=list, max_length=100)
    preview_urls: list[PreviewUrl] = Field(default_factory=list, max_length=100)
    init_script: str = Field(default="", max_length=20000)
    icon: str = Field(default="✨", min_length=1, max_length=16)


class UpdateQuickScenarioRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=64)
    prompt_template: str = Field(default=_DEFAULT_PROMPT_TEMPLATE, min_length=1, max_length=2000)
    skills: list[str] = Field(default_factory=list, max_length=100)
    preview_urls: list[PreviewUrl] = Field(default_factory=list, max_length=100)
    init_script: str = Field(default="", max_length=20000)
    icon: str = Field(default="✨", min_length=1, max_length=16)


def _normalize_skills(items: list[str]) -> list[str]:
    normalized: list[str] = []
    seen: set[str] = set()
    for item in items:
        value = item.strip()
        if not value or value in seen:
            continue
        seen.add(value)
        normalized.append(value)
    return normalized


def _normalize_preview_urls(items: list[PreviewUrl]) -> list[dict[str, str]]:
    normalized: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for item in items:
        name = item.name.strip()
        url = item.url.strip()
        if not name or not url:
            continue
        key = (name, url)
        if key in seen:
            continue
        seen.add(key)
        normalized.append({"name": name, "url": url})
    return normalized


@router.get("", response_model=list[QuickScenarioResponse])
def list_quick_scenarios(user_id: str = Depends(get_current_user_id)):
    store = get_quick_scenario_store()
    records = store.list_for_user(user_id)
    return [
        QuickScenarioResponse(
            id=record.id,
            name=record.name,
            prompt_template=record.prompt_template,
            skills=record.skills,
            preview_urls=[PreviewUrl(**item) for item in record.preview_urls],
            init_script=record.init_script,
            icon=record.icon,
            created_at=record.created_at,
            updated_at=record.updated_at,
        )
        for record in records
    ]


@router.post("", response_model=QuickScenarioResponse)
def create_quick_scenario(
    body: CreateQuickScenarioRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_quick_scenario_store()
    prompt_template = body.prompt_template.strip() or _DEFAULT_PROMPT_TEMPLATE
    init_script = body.init_script.strip()
    icon = body.icon.strip() or "✨"
    record = store.create(
        user_id=user_id,
        name=body.name.strip(),
        prompt_template=prompt_template,
        skills=_normalize_skills(body.skills),
        preview_urls=_normalize_preview_urls(body.preview_urls),
        init_script=init_script,
        icon=icon,
    )
    return QuickScenarioResponse(
        id=record.id,
        name=record.name,
        prompt_template=record.prompt_template,
        skills=record.skills,
        preview_urls=[PreviewUrl(**item) for item in record.preview_urls],
        init_script=record.init_script,
        icon=record.icon,
        created_at=record.created_at,
        updated_at=record.updated_at,
    )


@router.delete("/{scenario_id}")
def delete_quick_scenario(
    scenario_id: int,
    user_id: str = Depends(get_current_user_id),
):
    store = get_quick_scenario_store()
    deleted = store.delete(scenario_id, user_id=user_id)
    if not deleted:
        raise HTTPException(404, "Scenario not found")
    return {"ok": True}


@router.put("/{scenario_id}", response_model=QuickScenarioResponse)
def update_quick_scenario(
    scenario_id: int,
    body: UpdateQuickScenarioRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_quick_scenario_store()
    prompt_template = body.prompt_template.strip() or _DEFAULT_PROMPT_TEMPLATE
    init_script = body.init_script.strip()
    icon = body.icon.strip() or "✨"
    record = store.update(
        scenario_id,
        user_id=user_id,
        name=body.name.strip(),
        prompt_template=prompt_template,
        skills=_normalize_skills(body.skills),
        preview_urls=_normalize_preview_urls(body.preview_urls),
        init_script=init_script,
        icon=icon,
    )
    if record is None:
        raise HTTPException(404, "Scenario not found")
    return QuickScenarioResponse(
        id=record.id,
        name=record.name,
        prompt_template=record.prompt_template,
        skills=record.skills,
        preview_urls=[PreviewUrl(**item) for item in record.preview_urls],
        init_script=record.init_script,
        icon=record.icon,
        created_at=record.created_at,
        updated_at=record.updated_at,
    )
