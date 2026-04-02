"""Skill listing routes for the web UI."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query

from blade_agent.server.deps import get_current_user_id, get_engine

router = APIRouter(prefix="/api/skills", tags=["skills"])


@router.get("")
def list_skills(user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    return engine.list_skills()


@router.get("/search")
def search_skills(
    q: str = Query(..., description="Search query"),
    limit: int = Query(10, ge=1, le=50, description="Maximum number of results"),
    user_id: str = Depends(get_current_user_id),
):
    """Search skills by query using semantic search."""
    engine = get_engine()
    results = engine.search_skills(q, top_k=limit)
    return {"results": results}


@router.get("/{skill_name:path}")
def get_skill(skill_name: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    skill = engine.get_skill(skill_name)
    if not skill:
        raise HTTPException(404, "Skill not found")
    return skill
