"""Skill listing routes for the web UI."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_current_user_id, get_engine

router = APIRouter(prefix="/api/skills", tags=["skills"])
skill_store_router = APIRouter(prefix="/api/skill-store", tags=["skills"])


def _registry_token(auth: AuthenticatedUser) -> str | None:
    return auth.token if auth.auth_type == "casdoor" else None


@router.get("")
def list_skills(user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    return engine.list_skills()


@router.get("/search")
def search_skills(
    q: str = Query(..., description="Search query"),
    limit: int = Query(10, ge=1, le=50, description="Maximum number of results"),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """Search skills by query using semantic search."""
    engine = get_engine()
    results = engine.search_skills(q, top_k=limit, registry_token=_registry_token(auth))
    return {"results": results}


@skill_store_router.get("/stats")
def get_global_skill_stats(auth: AuthenticatedUser = Depends(get_current_auth)):
    engine = get_engine()
    return engine.get_global_skill_stats(_registry_token(auth))


@router.get("/{skill_id:path}")
def get_skill(skill_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    skill = engine.get_skill(skill_id)
    if not skill:
        raise HTTPException(404, "Skill not found")
    return skill
