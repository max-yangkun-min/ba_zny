"""Prod agents routes (initial version)."""

from __future__ import annotations

from dataclasses import asdict
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_agent_biz_role_store,
    get_current_auth,
    get_engine,
)
from blade_agent.server.routes.prod_solution import _run_multica_json

router = APIRouter(prefix="/api/prod_agents", tags=["prod-agents"])


class PreviewUrl(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    url: str = Field(..., min_length=1, max_length=2000)


class CreateAgentBizRoleRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    agent_id: str | None = None
    solution_id: str = Field(..., min_length=1, max_length=128)
    biz_role_id: str = Field(..., min_length=1, max_length=128)
    agent_template: str = Field(default="", max_length=200000)
    initial_mode: str | None = Field(default=None, max_length=64)
    skills: list[str] = Field(default_factory=list, max_length=200)
    skills_data: dict[str, str] = Field(default_factory=dict)
    init_script: str = Field(default="", max_length=200000)
    layout_type: str = Field(default="default", max_length=64)
    preview_urls: list[PreviewUrl] = Field(default_factory=list, max_length=200)
    runtime_id: str = Field(default="", max_length=256)
    visibility: str = Field(default="workspace", max_length=32)
    instructions: str = Field(default="", max_length=200000)


def _normalize_skills(items: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        skill = item.strip()
        if not skill or skill in seen:
            continue
        seen.add(skill)
        out.append(skill)
    return out


def _normalize_preview_urls(items: list[PreviewUrl]) -> list[dict[str, str]]:
    seen: set[tuple[str, str]] = set()
    out: list[dict[str, str]] = []
    for item in items:
        name = item.name.strip()
        url = item.url.strip()
        if not name or not url:
            continue
        key = (name, url)
        if key in seen:
            continue
        seen.add(key)
        out.append({"name": name, "url": url})
    return out


def _sync_builtin_solutions() -> None:
    engine = get_engine()
    registry = getattr(engine, "solution_registry", getattr(engine, "_solution_registry", None))
    if registry is None:
        return
    payload: list[dict[str, Any]] = []
    for solution in registry.list_all():
        payload.append(
            {
                "solution_id": solution.id,
                "solution_name": solution.name,
                "layout_type": solution.layout_type,
                "initial_mode": solution.initial_mode,
                "role_ids": [role.id for role in solution.roles],
            }
        )
    get_agent_biz_role_store().sync_builtin_solutions(payload)


@router.get("")
def list_prod_agents(
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _sync_builtin_solutions()
    records = get_agent_biz_role_store().list_for_user(auth.user_id)
    return {"items": [asdict(record) for record in records]}


@router.get("/catalog/solutions")
def list_solution_catalog() -> dict[str, list[dict[str, Any]]]:
    _sync_builtin_solutions()
    engine = get_engine()
    registry = getattr(engine, "solution_registry", getattr(engine, "_solution_registry", None))
    if registry is None:
        return {"items": []}
    items: list[dict[str, Any]] = []
    for solution in registry.list_all():
        items.append(
            {
                "id": solution.id,
                "name": solution.name,
                "layout_type": solution.layout_type,
                "initial_mode": solution.initial_mode,
                "roles": [
                    {"id": role.id, "name": role.name, "description": getattr(role, "description", "")}
                    for role in solution.roles
                ],
            }
        )
    return {"items": items}


def _as_items(payload: Any) -> list[dict[str, Any]]:
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]
    if isinstance(payload, dict):
        items = payload.get("items", payload)
        if isinstance(items, list):
            return [item for item in items if isinstance(item, dict)]
    return []


def _match_provider(runtime: dict[str, Any], provider_key: str) -> bool:
    key = provider_key.strip().lower()
    candidates = [
        runtime.get("provider"),
        runtime.get("provider_name"),
        runtime.get("name"),
    ]
    for item in candidates:
        if isinstance(item, str) and key in item.strip().lower():
            return True
    return False


@router.get("/{provider_key}")
def get_prod_agent(
    provider_key: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    # 兼容旧逻辑：abr_ 走本地模板记录查询
    if provider_key.startswith("abr_"):
        try:
            record = get_agent_biz_role_store().get(provider_key, user_id=auth.user_id)
        except KeyError as exc:
            raise HTTPException(404, f"prod agent not found: {provider_key}") from exc
        return asdict(record)

    runtimes = _as_items(_run_multica_json(["runtime", "list", "--output", "json"]))
    runtime = next((item for item in runtimes if _match_provider(item, provider_key)), None)
    if runtime is None:
        raise HTTPException(404, f"runtime provider not found: {provider_key}")
    runtime_id = str(runtime.get("id") or "").strip()
    if not runtime_id:
        raise HTTPException(404, f"runtime id not found for provider: {provider_key}")

    agents = _as_items(_run_multica_json(["agent", "list", "--include-archived", "--output", "json"]))
    matched_agents = [
        item for item in agents
        if str(item.get("runtime_id") or item.get("runtimeId") or "").strip() == runtime_id
    ]
    if not matched_agents:
        raise HTTPException(404, f"agent not found for provider: {provider_key}")
    return {
        "provider": provider_key,
        "runtime": runtime,
        "agent": matched_agents[0],
    }


@router.post("")
def create_prod_agent(
    body: CreateAgentBizRoleRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _sync_builtin_solutions()
    engine = get_engine()
    registry_token = auth.token or None
    normalized_skills = _normalize_skills(body.skills)
    synced_skills_data: dict[str, Any] = {}
    for skill_id in normalized_skills:
        try:
            skill = engine.get_skill(skill_id, registry_token=registry_token)
        except Exception:
            skill = None
        if not skill:
            continue
        synced_skills_data[skill_id] = {
            "name": skill.get("name"),
            "description": skill.get("description"),
            "preview_urls": skill.get("preview_urls") or skill.get("previewUrls") or skill.get("urls") or [],
        }
    record = get_agent_biz_role_store().create(
        user_id=auth.user_id,
        name=body.name.strip(),
        agent_id=body.agent_id,
        solution_id=body.solution_id.strip(),
        biz_role_id=body.biz_role_id.strip(),
        agent_template=body.agent_template.strip(),
        initial_mode=body.initial_mode.strip() if isinstance(body.initial_mode, str) else None,
        skills=normalized_skills,
        skills_data=synced_skills_data,
        skills_data_raw={str(k): str(v) for k, v in body.skills_data.items()},
        init_script=body.init_script.strip(),
        layout_type=body.layout_type.strip() or "default",
        preview_urls=_normalize_preview_urls(body.preview_urls),
        runtime_id=body.runtime_id.strip(),
        visibility=body.visibility.strip() or "workspace",
        instructions=body.instructions.strip(),
    )
    return asdict(record)
