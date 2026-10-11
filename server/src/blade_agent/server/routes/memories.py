"""Memory management routes."""

from __future__ import annotations

import re
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from blade_agent.host.memory import MEMORY_CONTENT_MAX_LENGTH, MemoryServiceError
from blade_agent.host.solutions import (
    SolutionNotFound,
    solution_ref_manifest_id,
)
from blade_agent.host.solutions.remote_sync import (
    InvalidSolutionRefError,
    RemoteSolutionError,
    RemoteSolutionManifestError,
)
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_current_auth,
    get_current_user_id,
    get_engine,
    get_registry_pat_for_user,
    get_user_db,
)

router = APIRouter(prefix="/api/memories", tags=["memories"])


# ---------------------------------------------------------------------------
# Response / request models
# ---------------------------------------------------------------------------


class MemoryResponse(BaseModel):
    id: int
    type: str
    content: str
    skill_name: str | None
    record_type: str | None = None
    scope: str | None = None
    owner: str | None = None
    topic: str | None = None
    mem0_id: str | None = None
    superseded_by: int | None = None
    write_reason: str | None = None
    created_at: str
    updated_at: str | None
    hit_count: int
    last_hit_at: str | None
    disabled: bool
    source_session: str
    # 角色/技能记忆是公共的，所有人都能查看，但只有写入者能改内容/删除。
    editable: bool = True
    # 编辑/删除之外，共享记忆任何看得到的人都能单独为自己启停（个人化覆盖，
    # 不影响其他人）——editable=False 时这个仍可能是 True。
    can_toggle: bool = True


class MemoryListResponse(BaseModel):
    items: list[MemoryResponse]
    total: int


class MemoryUpdateBody(BaseModel):
    content: str | None = Field(None, min_length=1, max_length=MEMORY_CONTENT_MAX_LENGTH)
    type: Literal["feedback", "experience"] | None = None
    skill_name: str | None = Field(None, max_length=255)
    record_type: Literal["memory", "skill_comment"] | None = None
    scope: str | None = Field(None, max_length=255)
    owner: str | None = Field(None, max_length=255)
    topic: str | None = Field(None, max_length=255)
    mem0_id: str | None = Field(None, max_length=255)
    write_reason: str | None = Field(None, max_length=500)


class MemoryCreateBody(BaseModel):
    content: str = Field(..., min_length=1, max_length=MEMORY_CONTENT_MAX_LENGTH)
    type: Literal["feedback", "experience"] = "feedback"
    skill_name: str | None = Field(None, max_length=255)
    record_type: Literal["memory", "skill_comment"] | None = None
    scope: str | None = Field(None, max_length=255)
    owner: str | None = Field(None, max_length=255)
    topic: str | None = Field(None, max_length=255)
    mem0_id: str | None = Field(None, max_length=255)
    write_reason: str | None = Field(None, max_length=500)


class MemoryPatchBody(BaseModel):
    disabled: bool


MANUAL_SOURCE_SESSION = "manual"
BIZ_ROLE_OWNER_RE = re.compile(r"^solution:(?P<solution_id>.+)/biz_role:(?P<biz_role_id>[^/]+)$")


class BatchBody(BaseModel):
    action: Literal["delete", "disable", "enable"]
    ids: list[int] = Field(..., min_length=1, max_length=100)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


# 角色记忆和技能记忆写给所有人用，检索侧本来就跨用户召回，所以记忆页也必须让所有人
# 看得到——否则用户在对话里看到「参考了历史经验」，点进来却是 0 条。
SHARED_SCOPES = ("biz_role", "skill_comment")


def _to_response(mem: dict[str, Any], *, user_id: str | None = None) -> MemoryResponse:
    is_owner = user_id is None or mem.get("user_id") == user_id
    # 作者已经禁用了共享行本身时，任何人的个人化覆盖都救不活它（见 store.py
    # _override_alias_and_expr）——这种情况下不该再给非所有者展示一个点了也
    # 没用的启停按钮。base_disabled 缺失（如走了没带这列的旧查询路径）时按
    # 未禁用处理，不影响原有 owner-only 场景。
    base_disabled = bool(mem.get("base_disabled", False))
    can_toggle = is_owner or (mem.get("scope") in SHARED_SCOPES and not base_disabled)
    return MemoryResponse(
        editable=is_owner,
        can_toggle=can_toggle,
        id=mem["id"],
        type=mem["type"],
        content=mem["content"],
        skill_name=mem.get("skill_name"),
        record_type=mem.get("record_type"),
        scope=mem.get("scope"),
        owner=mem.get("owner"),
        topic=mem.get("topic"),
        mem0_id=mem.get("mem0_id"),
        superseded_by=mem.get("superseded_by"),
        write_reason=mem.get("write_reason"),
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


def _get_memory_service():
    engine = get_engine()
    return getattr(engine, "memory_service", None)


def _validate_biz_role_owner(
    *, auth: AuthenticatedUser, scope: str, owner: str | None
) -> str | None:
    user_id = auth.user_id
    if scope != "biz_role":
        return owner
    if not owner:
        raise HTTPException(400, "BizRole memory owner is required")
    match = BIZ_ROLE_OWNER_RE.fullmatch(owner)
    if match is None:
        raise HTTPException(422, "Invalid BizRole memory owner")

    solution_id = match.group("solution_id")
    biz_role_id = match.group("biz_role_id")
    engine = get_engine()
    staged_solution = None
    try:
        # 只有 Hub 方案（坐标总是 org/name）按当前用户判可见；内置方案不取凭证
        viewer_token = (
            get_registry_pat_for_user(auth.user_id, bearer_token=auth.token) or auth.token
            if "/" in solution_id
            else None
        )
        solution, is_builtin = engine.solution_for_new_session(
            solution_id, viewer_token=viewer_token
        )
        if not is_builtin:
            staged_solution = solution
    except (KeyError, SolutionNotFound) as exc:
        raise HTTPException(422, f"unknown solution_id: {solution_id}") from exc
    except RemoteSolutionManifestError as exc:
        raise HTTPException(422, exc.user_message) from exc
    except InvalidSolutionRefError as exc:
        raise HTTPException(422, str(exc)) from exc
    except RemoteSolutionError as exc:
        raise HTTPException(502, str(exc)) from exc

    resolved_solution_id = (
        solution_ref_manifest_id(solution.ref)
        if solution.ref is not None
        else solution.id
    )

    try:
        valid_ids = {role.id for role in getattr(solution, "roles", ())}
        if biz_role_id not in valid_ids:
            raise HTTPException(422, f"unknown biz_role_id: {biz_role_id}")

        whitelist = get_user_db().get_biz_role_whitelist(user_id, resolved_solution_id)
        if whitelist is not None and biz_role_id not in set(whitelist):
            raise HTTPException(403, "BizRole is not available for this user")
        return f"solution:{resolved_solution_id}/biz_role:{biz_role_id}"
    finally:
        if staged_solution is not None:
            engine.release_staged_solution(staged_solution)


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.post("", response_model=MemoryResponse, status_code=201)
def create_memory(
    body: MemoryCreateBody,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_id = auth.user_id
    store = _get_memory_store()
    skill_name = body.skill_name.strip() if body.skill_name else None
    record_type = body.record_type or ("skill_comment" if skill_name else "memory")
    scope = body.scope or ("skill_comment" if record_type == "skill_comment" else "user")
    owner = body.owner or (skill_name if record_type == "skill_comment" else user_id)
    if not owner:
        raise HTTPException(400, "Memory owner is required")
    if record_type == "skill_comment" and scope != "skill_comment":
        raise HTTPException(400, "Skill Comment must use skill_comment scope")
    if record_type == "memory" and scope == "skill_comment":
        raise HTTPException(400, "Memory cannot use skill_comment scope")
    if record_type == "memory":
        if scope == "user":
            if body.owner not in (None, "", user_id):
                raise HTTPException(400, "User memory owner must match current user")
            owner = user_id
        owner = _validate_biz_role_owner(auth=auth, scope=scope, owner=owner)
    service = _get_memory_service()
    try:
        if record_type == "skill_comment":
            if service is not None:
                new_id = service.add_skill_comment(
                    type=body.type,
                    content=body.content,
                    source_session=MANUAL_SOURCE_SESSION,
                    user_id=user_id,
                    skill_name=owner,
                    topic=body.topic,
                    write_reason=body.write_reason,
                )
            else:
                new_id = store.add(
                    type=body.type,
                    content=body.content,
                    source_session=MANUAL_SOURCE_SESSION,
                    user_id=user_id,
                    skill_name=owner,
                    record_type="skill_comment",
                    scope="skill_comment",
                    owner=owner,
                    topic=body.topic,
                    write_reason=body.write_reason,
                )
        elif service is not None:
            new_id = service.add_memory(
                type=body.type,
                content=body.content,
                source_session=MANUAL_SOURCE_SESSION,
                user_id=user_id,
                scope=scope,
                owner=owner,
                topic=body.topic,
                write_reason=body.write_reason,
            )
        else:
            new_id = store.add(
                type=body.type,
                content=body.content,
                source_session=MANUAL_SOURCE_SESSION,
                user_id=user_id,
                skill_name=skill_name or None,
                record_type=record_type,
                scope=scope,
                owner=owner,
                topic=body.topic,
                mem0_id=body.mem0_id,
                write_reason=body.write_reason,
            )
    except MemoryServiceError as exc:
        raise HTTPException(502, str(exc)) from exc
    mem = store.get(new_id, user_id=user_id)
    if mem is None:
        raise HTTPException(500, "Memory created but not retrievable")
    return _to_response(mem)


@router.get("", response_model=MemoryListResponse)
def list_memories(
    keyword: str | None = Query(None),
    skill_name: str | None = Query(None),
    type: str | None = Query(None),
    record_type: str | None = Query(None),
    scope: str | None = Query(None),
    owner: str | None = Query(None),
    topic: str | None = Query(None),
    status: str | None = Query(None),
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=100),
    user_id: str = Depends(get_current_user_id),
):
    store = _get_memory_store()
    kwargs: dict[str, Any] = {
        "offset": offset,
        "limit": limit,
        "shared_scopes": SHARED_SCOPES,
    }
    if keyword:
        kwargs["keyword"] = keyword
    if type:
        kwargs["type"] = type
    if record_type:
        kwargs["record_type"] = record_type
    if scope:
        kwargs["scope"] = scope
    if owner:
        kwargs["owner"] = owner
    if topic:
        kwargs["topic"] = topic
    if status:
        kwargs["status"] = status
    if skill_name is not None:
        # "__none__" is a sentinel meaning "general only" (skill_name IS NULL).
        kwargs["skill_name"] = None if skill_name == "__none__" else skill_name

    items, total = store.list_page(user_id, **kwargs)
    return MemoryListResponse(
        items=[_to_response(m, user_id=user_id) for m in items],
        total=total,
    )


@router.get("/{memory_id}", response_model=MemoryResponse)
def get_memory(
    memory_id: int,
    user_id: str = Depends(get_current_user_id),
):
    store = _get_memory_store()
    mem = store.get_visible(memory_id, user_id=user_id, shared_scopes=SHARED_SCOPES)
    if not mem:
        raise HTTPException(404, "Memory not found")
    return _to_response(mem, user_id=user_id)


@router.put("/{memory_id}", response_model=MemoryResponse)
def update_memory(
    memory_id: int,
    body: MemoryUpdateBody,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_id = auth.user_id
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
    for field in ("record_type", "scope", "owner", "topic", "write_reason"):
        if field in provided:
            update_kwargs[field] = getattr(body, field)

    if not update_kwargs:
        raise HTTPException(400, "No fields to update")
    current = store.get(memory_id, user_id=user_id)
    if current is None:
        raise HTTPException(404, "Memory not found")
    next_scope = update_kwargs.get("scope", current.get("scope"))
    next_owner = update_kwargs.get("owner", current.get("owner"))
    next_record_type = update_kwargs.get("record_type", current.get("record_type"))
    if next_record_type == "skill_comment":
        next_skill_name = update_kwargs.get("skill_name", current.get("skill_name"))
        if not next_skill_name:
            raise HTTPException(400, "Skill Comment skill_name is required")
        if "scope" in update_kwargs and update_kwargs["scope"] != "skill_comment":
            raise HTTPException(400, "Skill Comment must use skill_comment scope")
        if "owner" in update_kwargs and update_kwargs["owner"] != next_skill_name:
            raise HTTPException(400, "Skill Comment owner must match skill_name")
        update_kwargs["scope"] = "skill_comment"
        update_kwargs["owner"] = next_skill_name
        next_scope = "skill_comment"
        next_owner = next_skill_name
    elif next_record_type == "memory":
        if next_scope == "skill_comment":
            raise HTTPException(400, "Memory cannot use skill_comment scope")
        if next_scope == "user":
            if "owner" in update_kwargs and update_kwargs["owner"] not in (None, "", user_id):
                raise HTTPException(400, "User memory owner must match current user")
            update_kwargs["owner"] = user_id
            next_owner = user_id
        next_owner = _validate_biz_role_owner(
            auth=auth,
            scope=str(next_scope or ""),
            owner=str(next_owner or "") if next_owner is not None else None,
        )
        update_kwargs["owner"] = next_owner

    service = _get_memory_service()
    try:
        if service is not None:
            ok = service.update_memory(memory_id=memory_id, user_id=user_id, **update_kwargs)
        else:
            ok = store.update(memory_id, user_id=user_id, **update_kwargs)
        if not ok:
            raise HTTPException(404, "Memory not found")
    except MemoryServiceError as exc:
        raise HTTPException(502, str(exc)) from exc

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
    mem = store.get_visible(memory_id, user_id=user_id, shared_scopes=SHARED_SCOPES)
    if mem is None:
        raise HTTPException(404, "Memory not found")
    is_owner = mem.get("user_id") == user_id

    if is_owner:
        service = _get_memory_service()
        try:
            if service is not None:
                ok = service.update_memory(
                    memory_id=memory_id,
                    user_id=user_id,
                    disabled=int(body.disabled),
                )
            else:
                ok = store.update(memory_id, user_id=user_id, disabled=int(body.disabled))
            if not ok:
                raise HTTPException(404, "Memory not found")
        except MemoryServiceError as exc:
            raise HTTPException(502, str(exc)) from exc
    else:
        # 非所有者只能改共享记忆（biz_role/skill_comment）在自己这边的启停——
        # get_visible 已经把可见范围限定在"自己的 + 共享的"，走到这里必然是
        # 后者。只写个人化覆盖，不碰原记录，其他用户看到的状态不受影响。
        store.set_user_override(memory_id, user_id, body.disabled)

    mem = store.get_visible(memory_id, user_id=user_id, shared_scopes=SHARED_SCOPES)
    if mem is None:
        raise HTTPException(404, "Memory not found")
    return _to_response(mem, user_id=user_id)


@router.delete("/{memory_id}")
def delete_memory(
    memory_id: int,
    user_id: str = Depends(get_current_user_id),
):
    store = _get_memory_store()
    service = _get_memory_service()
    try:
        if service is not None:
            ok = service.delete_memory(memory_id=memory_id, user_id=user_id)
        else:
            ok = store.delete(memory_id, user_id=user_id)
        if not ok:
            raise HTTPException(404, "Memory not found")
    except MemoryServiceError as exc:
        raise HTTPException(502, str(exc)) from exc
    return {"ok": True}


@router.post("/batch")
def batch_operation(
    body: BatchBody,
    user_id: str = Depends(get_current_user_id),
):
    store = _get_memory_store()
    if body.action == "delete":
        # 走 service 逐条删，向量库那边才会跟着清干净；没有 service 时退回批量 SQL。
        service = _get_memory_service()
        if service is not None:
            count = sum(
                1
                for memory_id in body.ids
                if service.delete_memory(memory_id=memory_id, user_id=user_id)
            )
        else:
            count = store.batch_delete(body.ids, user_id=user_id)
    elif body.action in ("disable", "enable"):
        disabled = body.action == "disable"
        owned_ids: list[int] = []
        shared_ids: list[int] = []
        for memory_id in body.ids:
            mem = store.get_visible(memory_id, user_id=user_id, shared_scopes=SHARED_SCOPES)
            if mem is None:
                continue
            if mem.get("user_id") == user_id:
                owned_ids.append(memory_id)
            else:
                # get_visible 已限定可见范围，非所有者能看到的只剩共享记忆。
                shared_ids.append(memory_id)
        count = 0
        if owned_ids:
            count += store.batch_update_disabled(
                owned_ids, user_id=user_id, disabled=int(disabled)
            )
        for memory_id in shared_ids:
            store.set_user_override(memory_id, user_id, disabled)
        count += len(shared_ids)
    else:
        raise HTTPException(400, f"Unknown action: {body.action}")
    return {"ok": True, "count": count}
