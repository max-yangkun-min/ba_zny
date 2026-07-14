"""Project favorite routes for Agent Board."""

from __future__ import annotations

from dataclasses import asdict

from fastapi import APIRouter, Depends, HTTPException

from ..deps import get_agent_board_store, get_current_user_id

router = APIRouter(prefix="/api/agent-board", tags=["agent-board"])


@router.get("/projects/favorites")
async def list_favorite_projects(user_id: str = Depends(get_current_user_id)):
    store = get_agent_board_store()
    return [asdict(project) for project in store.list_favorites_for_user(user_id)]


@router.put("/projects/{project_id}/favorite")
async def favorite_project(
    project_id: int, user_id: str = Depends(get_current_user_id)
):
    store = get_agent_board_store()
    project = store.set_favorite_for_user(project_id, user_id, True)
    if project is None:
        raise HTTPException(404, "项目不存在")
    return asdict(project)


@router.delete("/projects/{project_id}/favorite")
async def unfavorite_project(
    project_id: int, user_id: str = Depends(get_current_user_id)
):
    store = get_agent_board_store()
    project = store.set_favorite_for_user(project_id, user_id, False)
    if project is None:
        raise HTTPException(404, "项目不存在")
    return asdict(project)
