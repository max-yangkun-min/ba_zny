"""Memory management routes."""

from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from blade_agent.server.deps import get_current_user_id, get_engine

router = APIRouter(prefix="/api/memories", tags=["memories"])


# ---------------------------------------------------------------------------
# Response / request models
# ---------------------------------------------------------------------------


class MemoryResponse(BaseModel):
    id: int
    type: str
    content: str
    skill_name: str | None
    created_at: str
    updated_at: str | None
    hit_count: int
    last_hit_at: str | None
    disabled: bool
    source_session: str


class MemoryListResponse(BaseModel):
    items: list[MemoryResponse]
    total: int


class MemoryUpdateBody(BaseModel):
    content: str | None = Field(None, min_length=1, max_length=500)
    type: Literal["feedback", "experience"] | None = None
    skill_name: str | None = Field(None, max_length=255)


class MemoryCreateBody(BaseModel):
    content: str = Field(..., min_length=1, max_length=500)
    type: Literal["feedback", "experience"] = "feedback"
    skill_name: str | None = Field(None, max_length=255)


class MemoryPatchBody(BaseModel):
    disabled: bool


MANUAL_SOURCE_SESSION = "manual"


class BatchBody(BaseModel):
    action: Literal["delete", "disable", "enable"]
    ids: list[int] = Field(..., min_length=1, max_length=100)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _to_response(mem: dict[str, Any]) -> MemoryResponse:
    return MemoryResponse(
        id=mem["id"],
        type=mem["type"],
        content=mem["content"],
        skill_name=mem.get("skill_name"),
        created_at=mem["created_at"],
        updated_at=mem.get("updated_at"),
        hit_count=mem.get("hit_count", 0),
        last_hit_at=mem.get("last_hit_at"),
        disabled=bool(mem.get("disabled", 0)),
        source_session=mem["source_session"],
    )


def _get_memory_store():
    engine = get_engine()
    store = engine.memory_store
    if store is None:
        raise HTTPException(501, "Memory feature not enabled")
    return store


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.post("", response_model=MemoryResponse, status_code=201)
def create_memory(
    body: MemoryCreateBody,
    user_id: str = Depends(get_current_user_id),
):
    store = _get_memory_store()
    skill_name = body.skill_name.strip() if body.skill_name else None
    new_id = store.add(
        type=body.type,
        content=body.content,
        source_session=MANUAL_SOURCE_SESSION,
        user_id=user_id,
        skill_name=skill_name or None,
    )
    mem = store.get(new_id, user_id=user_id)
    if mem is None:
        raise HTTPException(500, "Memory created but not retrievable")
    return _to_response(mem)


@router.get("", response_model=MemoryListResponse)
def list_memories(
    keyword: str | None = Query(None),
    skill_name: str | None = Query(None),
    type: str | None = Query(None),
    status: str | None = Query(None),
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=100),
    user_id: str = Depends(get_current_user_id),
):
    store = _get_memory_store()
    kwargs: dict[str, Any] = {
        "offset": offset,
        "limit": limit,
    }
    if keyword:
        kwargs["keyword"] = keyword
    if type:
        kwargs["type"] = type
    if status:
        kwargs["status"] = status
    if skill_name is not None:
        # "__none__" is a sentinel meaning "general only" (skill_name IS NULL).
        kwargs["skill_name"] = None if skill_name == "__none__" else skill_name

    items, total = store.list_page(user_id, **kwargs)
    return MemoryListResponse(
        items=[_to_response(m) for m in items],
        total=total,
    )


@router.get("/{memory_id}", response_model=MemoryResponse)
def get_memory(
    memory_id: int,
    user_id: str = Depends(get_current_user_id),
):
    store = _get_memory_store()
    mem = store.get(memory_id, user_id=user_id)
    if not mem:
        raise HTTPException(404, "Memory not found")
    return _to_response(mem)


@router.put("/{memory_id}", response_model=MemoryResponse)
def update_memory(
    memory_id: int,
    body: MemoryUpdateBody,
    user_id: str = Depends(get_current_user_id),
):
    store = _get_memory_store()
    # Build update kwargs — only include explicitly provided fields.
    # Use model_fields_set to distinguish "not sent" from "sent as null".
    update_kwargs: dict[str, Any] = {}
    provided = body.model_fields_set
    if "content" in provided:
        update_kwargs["content"] = body.content
    if "type" in provided:
        update_kwargs["type"] = body.type
    if "skill_name" in provided:
        update_kwargs["skill_name"] = body.skill_name  # may be None (clear to general)

    if not update_kwargs:
        raise HTTPException(400, "No fields to update")

    ok = store.update(memory_id, user_id=user_id, **update_kwargs)
    if not ok:
        raise HTTPException(404, "Memory not found")

    mem = store.get(memory_id, user_id=user_id)
    if mem is None:
        raise HTTPException(404, "Memory not found")
    return _to_response(mem)


@router.patch("/{memory_id}", response_model=MemoryResponse)
def patch_memory(
    memory_id: int,
    body: MemoryPatchBody,
    user_id: str = Depends(get_current_user_id),
):
    store = _get_memory_store()
    ok = store.update(memory_id, user_id=user_id, disabled=int(body.disabled))
    if not ok:
        raise HTTPException(404, "Memory not found")

    mem = store.get(memory_id, user_id=user_id)
    if mem is None:
        raise HTTPException(404, "Memory not found")
    return _to_response(mem)


@router.delete("/{memory_id}")
def delete_memory(
    memory_id: int,
    user_id: str = Depends(get_current_user_id),
):
    store = _get_memory_store()
    ok = store.delete(memory_id, user_id=user_id)
    if not ok:
        raise HTTPException(404, "Memory not found")
    return {"ok": True}


@router.post("/batch")
def batch_operation(
    body: BatchBody,
    user_id: str = Depends(get_current_user_id),
):
    store = _get_memory_store()
    if body.action == "delete":
        count = store.batch_delete(body.ids, user_id=user_id)
    elif body.action == "disable":
        count = store.batch_update_disabled(body.ids, user_id=user_id, disabled=1)
    elif body.action == "enable":
        count = store.batch_update_disabled(body.ids, user_id=user_id, disabled=0)
    else:
        raise HTTPException(400, f"Unknown action: {body.action}")
    return {"ok": True, "count": count}
