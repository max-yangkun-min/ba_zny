"""Skill listing routes for the web UI."""

from __future__ import annotations

import httpx

import asyncio

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from blade_agent.server.catalog_reads import read_catalog
from blade_agent.host import Engine
from blade_agent.host.skills import (
    PartnerSkillInstallRequest,
    PartnerSkillInstallResult,
    SessionSkillUploadError,
    SessionSkillUploadRequest,
    SessionSkillUploadResult,
    upload_session_skill as write_session_skill,
)
from blade_agent.host.skills.registry import StoreSort
from blade_agent.host.skills.use_service import (
    SkillAmbiguousError,
    SkillArgumentError,
    SkillExecutionError,
    SkillNotFoundError,
    SkillUseError,
)
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_current_auth,
    get_current_user_id,
    get_engine,
    get_runner_internal_client,
    get_registry_pat_for_user,
    get_registry_pat_for_user_async,
)


router = APIRouter(prefix="/api/skills", tags=["skills"])
skill_store_router = APIRouter(prefix="/api/skill-store", tags=["skills"])
session_skills_router = APIRouter(prefix="/api/sessions", tags=["skills"])


def _registry_token(auth: AuthenticatedUser) -> str | None:
    return (
        get_registry_pat_for_user(auth.user_id, bearer_token=auth.token) or auth.token
    )


async def _registry_token_async(auth: AuthenticatedUser) -> str | None:
    return (
        await get_registry_pat_for_user_async(
            auth.user_id,
            bearer_token=auth.token,
        )
        or auth.token
    )


class SessionSkillSearchRequest(BaseModel):
    q: str
    limit: int = Field(default=10, ge=1, le=50)


class SessionSkillUseRequest(BaseModel):
    skill: str


class SessionSkillRunToolRequest(BaseModel):
    skill: str
    tool: str
    args: dict[str, Any] = Field(default_factory=dict)


def _get_owned_session_for_skills(engine: Engine, session_id: str, user_id: str):
    session = engine.get_session(session_id)
    if session is None:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    return session


def _service_or_503(engine: Engine):
    service = engine.skill_use_service
    if service is None:
        raise HTTPException(503, "Skill service is not available")
    return service


def _raise_skill_error(exc: Exception) -> None:
    if isinstance(exc, SkillNotFoundError):
        detail: dict[str, Any] = {"error": f"Skill '{exc.skill}' not found"}
        if exc.available_skills:
            detail["available_skills"] = exc.available_skills
        raise HTTPException(404, detail) from exc
    if isinstance(exc, SkillArgumentError):
        detail = {"error": exc.message}
        if exc.schema:
            detail["schema"] = exc.schema
        raise HTTPException(422, detail) from exc
    if isinstance(exc, SkillExecutionError):
        raise HTTPException(500, {"error": exc.message}) from exc
    if isinstance(exc, SkillUseError):
        message = getattr(exc, "message", None) or str(exc)
        raise HTTPException(
            getattr(exc, "status_code", 400), {"error": message}
        ) from exc
    raise exc


@router.get("")
def list_skills(user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    return engine.list_skills()


@router.get("/search")
def search_skills(
    q: str = Query(..., description="Search query"),
    limit: int = Query(10, ge=1, le=50, description="Maximum number of results"),
    include_builtin: bool = Query(True, description="Include built-in skills"),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """Search skills by query using semantic search."""
    engine = get_engine()
    results, hub_error = engine.search_skills_with_status(
        q,
        top_k=limit,
        registry_token=_registry_token(auth),
        include_builtin=include_builtin,
    )
    payload: dict[str, Any] = {"results": results}
    if hub_error:
        payload["hub_error"] = hub_error
    return payload


@router.get("/installed")
async def list_installed_skills(auth: AuthenticatedUser = Depends(get_current_auth)):
    """列出当前用户在远程 registry 已安装的所有 skill（透传 /api/me/skills）。"""
    engine = get_engine()
    token = await _registry_token_async(auth)
    return await read_catalog(
        "installed", auth.user_id, token, (),
        lambda remaining: asyncio.to_thread(
            engine.skill_registry.list_installed_skills, token, raise_on_error=True, timeout=remaining,
        ), budget=5,
    )


@skill_store_router.get("/catalog")
async def list_store_skills(
    limit: int = Query(1000, ge=1, le=1000, description="Maximum number of skills"),
    auth: AuthenticatedUser = Depends(get_current_auth),
    sort: StoreSort | None = None,
):
    """技能商店可见技能列表（透传 registry /api/skills，含 total/ok，条目带 is_installed）。

    放在 /api/skill-store 命名空间：不能占用 /api/skills/store——"store" 是
    合法的无命名空间技能 id，会被 /{skill_id:path} 语义遮蔽。
    """
    engine = get_engine()
    token = await _registry_token_async(auth)

    async def load(remaining: float):
        data = await asyncio.to_thread(
            engine.skill_registry.list_store_skills, token, limit=limit, sort=sort,
            raise_on_error=True, timeout=remaining,
        )
        if data.get("ok") is not True:
            raise ValueError("Invalid Hub catalog")
        return data

    return await read_catalog("skills", auth.user_id, token, (limit, sort), load)


@skill_store_router.get("/preview/{skill_id:path}")
def preview_store_skill(skill_id: str, auth: AuthenticatedUser = Depends(get_current_auth)):
    detail = get_engine().skill_registry.preview_store_skill(skill_id, _registry_token(auth))
    if detail is None:
        raise HTTPException(404, "Skill preview not available")
    return detail


@router.get("/scenario-resources")
def list_scenario_resources_from_bladehub(
    limit: int = Query(
        500, ge=1, le=2000, description="Maximum number of scenario resources"
    ),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    engine = get_engine()
    items = engine.skill_registry.list_remote_scenario_resources(
        _registry_token(auth),
        limit=limit,
    )
    return {"items": items}


class StoreSkillInstallRequest(BaseModel):
    skill: str = Field(min_length=1, max_length=256)


@skill_store_router.post("/install")
def install_store_skill(
    body: StoreSkillInstallRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """用户级安装（hub star），技能页"安装并使用"点击时调用，不依赖会话。"""
    engine = get_engine()
    try:
        engine.skill_registry.install_hub_skill(
            body.skill, registry_token=_registry_token(auth)
        )
    except SkillUseError as exc:
        _raise_skill_error(exc)
    except Exception as exc:
        raise HTTPException(502, "安装 Blade Hub 技能失败") from exc
    return {"ok": True}


@skill_store_router.get("/stats")
def get_global_skill_stats(auth: AuthenticatedUser = Depends(get_current_auth)):
    engine = get_engine()
    return engine.get_global_skill_stats(_registry_token(auth))


@router.get("/{skill_id:path}")
def get_skill(
    skill_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    engine = get_engine()
    skill = engine.get_skill(
        skill_id, registry_token=_registry_token(auth), installed_only=True
    )
    if not skill:
        raise HTTPException(404, "Skill not found")
    return skill


async def _upload_session_skill(
    session_id: str,
    body: SessionSkillUploadRequest,
    user_id: str,
    engine: Engine,
):
    """Upload a session-local skill without going through the registry."""
    session = engine.get_session(session_id)
    if session is None:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")


    skill_root = await asyncio.to_thread(engine.session_manager.sandbox_skill_root, session_id)
    try:
        result = await engine.with_session_skills_async(
            session_id,
            lambda: write_session_skill(skill_root, body),
        )
    except SessionSkillUploadError as exc:
        raise HTTPException(422, str(exc)) from exc

    engine.skill_registry.invalidate_session_skills(skill_root)

    try:
        await _service_or_503(engine).sync_session_skills(session_id)
    except SkillExecutionError as exc:
        raise HTTPException(
            503, "技能已上传到服务端，但同步到沙盒失败，请重新上传。"
        ) from exc

    await engine.chat.emit_partner_skill_installed(
        session_id,
        name=result.name,
        file_count=result.file_count,
    )
    return result


@session_skills_router.post(
    "/{session_id}/skills:upload",
    response_model=SessionSkillUploadResult,
)
async def upload_session_skill(
    session_id: str,
    body: SessionSkillUploadRequest,
    user_id: str = Depends(get_current_user_id),
    engine: Engine = Depends(get_engine),
):
    return await _upload_session_skill(session_id, body, user_id, engine)


@session_skills_router.post("/{session_id}/hub/skills:search")
def search_hub_skills(
    session_id: str,
    body: SessionSkillSearchRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    _get_owned_session_for_skills(engine, session_id, auth.user_id)
    service = _service_or_503(engine)
    with engine._scoped_registry_token(session_id, _registry_token(auth)):
        try:
            return service.search_hub(session_id, body.q, limit=body.limit)
        except Exception as exc:
            _raise_skill_error(exc)


@session_skills_router.post("/{session_id}/hub/skills:install")
async def install_hub_skill(
    session_id: str,
    body: SessionSkillUseRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    _get_owned_session_for_skills(engine, session_id, auth.user_id)
    service = _service_or_503(engine)
    with engine._scoped_registry_token(
        session_id,
        await _registry_token_async(auth),
    ):
        try:
            return await service.install_hub_skill(session_id, body.skill)
        except Exception as exc:
            _raise_skill_error(exc)


@session_skills_router.post("/{session_id}/hub/skills:use")
async def use_hub_skill(
    session_id: str,
    body: SessionSkillUseRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    _get_owned_session_for_skills(engine, session_id, auth.user_id)
    service = _service_or_503(engine)
    with engine._scoped_registry_token(
        session_id,
        await _registry_token_async(auth),
    ):
        try:
            return await service.use_hub_skill(session_id, body.skill)
        except SkillAmbiguousError as exc:
            return {"candidates": exc.candidates}
        except Exception as exc:
            _raise_skill_error(exc)


@session_skills_router.post("/{session_id}/hub/skills:update")
async def update_hub_skill(
    session_id: str,
    body: SessionSkillUseRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    _get_owned_session_for_skills(engine, session_id, auth.user_id)
    service = _service_or_503(engine)
    with engine._scoped_registry_token(
        session_id,
        await _registry_token_async(auth),
    ):
        try:
            return await service.update_skill(session_id, body.skill)
        except SkillAmbiguousError as exc:
            return {"candidates": exc.candidates}
        except Exception as exc:
            _raise_skill_error(exc)


@session_skills_router.post(
    "/{session_id}/skills:run-tool",
    include_in_schema=False,
)
async def run_session_skill_tool(
    session_id: str,
    body: SessionSkillRunToolRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    _get_owned_session_for_skills(engine, session_id, auth.user_id)
    service = _service_or_503(engine)
    from blade_agent.host.resources.runtime import scoped_skill_hook_configs

    token = await _registry_token_async(auth)
    try:
        response = await get_runner_internal_client().request("hooks", {
            "session_id": session_id, "user_id": auth.user_id, "registry_token": token or "",
        })
    except httpx.HTTPStatusError as exc:
        raise HTTPException(
            status_code=exc.response.status_code, detail="无法准备会话钩子。",
        ) from exc
    except httpx.RequestError as exc:
        raise HTTPException(status_code=503, detail="暂时无法准备会话钩子。") from exc
    with engine._scoped_registry_token(session_id, token), scoped_skill_hook_configs(
        session_id, response["configs"]
    ):
        try:
            return await service.run_skill_tool(session_id, body.skill, body.tool, body.args)
        except SkillAmbiguousError as exc:
            return {"candidates": exc.candidates}
        except Exception as exc:
            _raise_skill_error(exc)


@session_skills_router.post(
    "/{session_id}/skills:mcp-tools",
    include_in_schema=False,
)
async def list_session_skill_mcp_tools(
    session_id: str,
    body: SessionSkillUseRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    """Internal compatibility endpoint used by the legacy MCP stdio adapter."""
    _get_owned_session_for_skills(engine, session_id, auth.user_id)
    service = _service_or_503(engine)
    try:
        return await service.list_mcp_tools(session_id, body.skill)
    except SkillAmbiguousError as exc:
        return {"candidates": exc.candidates}
    except Exception as exc:
        _raise_skill_error(exc)


@session_skills_router.post(
    "/{session_id}/skills/install",
    response_model=PartnerSkillInstallResult,
)
async def install_skill(
    session_id: str,
    body: PartnerSkillInstallRequest,
    user_id: str = Depends(get_current_user_id),
    engine: Engine = Depends(get_engine),
):
    return await _upload_session_skill(session_id, body, user_id, engine)
