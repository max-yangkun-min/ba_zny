"""Skill listing routes for the web UI."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from blade_agent.host import Engine
from blade_agent.host.skills import (
    PartnerSkillInstallRequest,
    PartnerSkillInstallResult,
    SessionSkillUploadError,
    SessionSkillUploadRequest,
    SessionSkillUploadResult,
    upload_session_skill as write_session_skill,
)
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
    get_registry_pat_for_user,
)

router = APIRouter(prefix="/api/skills", tags=["skills"])
skill_store_router = APIRouter(prefix="/api/skill-store", tags=["skills"])
session_skills_router = APIRouter(prefix="/api/sessions", tags=["skills"])


def _registry_token(auth: AuthenticatedUser) -> str | None:
    # 透传给 Skill Registry 的必须是 user-scoped 凭证。get_registry_pat_for_user 会返回
    # 本地 key 或即时签发一枚用户级 v3 PAT；auth.token 仅兜底（legacy 本地 key 认证时
    # auth.token 是 service JWT，不能代表用户，故不能优先用）。
    return (
        get_registry_pat_for_user(auth.user_id, bearer_token=auth.token) or auth.token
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
    # 兜底其余 SkillUseError 子类（如 SkillNotInstalledError）：用各自 status_code +
    # message，避免落到下面 raise exc 变成 500。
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
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """Search skills by query using semantic search."""
    engine = get_engine()
    results = engine.search_skills(q, top_k=limit, registry_token=_registry_token(auth))
    return {"results": results}


@router.get("/installed")
def list_installed_skills(auth: AuthenticatedUser = Depends(get_current_auth)):
    """列出当前用户在远程 registry 已安装的所有 skill（透传 /api/me/skills）。"""
    engine = get_engine()
    return engine.skill_registry.list_installed_skills(_registry_token(auth))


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
    # 这个 REST 端点 agent 在沙箱里可 curl 到（有 BLADE_API_TOKEN）：用 installed_only
    # 堵掉「模型绕过 tool、直接拉未安装 skill 真内容」。本地已装/会话 skill 不受影响
    # （get_skill 命中本地直接返真内容，installed_only 只作用于远程拉取）。
    skill = engine.get_skill(
        skill_id, registry_token=_registry_token(auth), installed_only=True
    )
    if not skill:
        raise HTTPException(404, "Skill not found")
    return skill


def _upload_session_skill(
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

    try:
        result = write_session_skill(engine.get_session_sandbox(session_id), body)
    except SessionSkillUploadError as exc:
        raise HTTPException(422, str(exc)) from exc

    engine.skill_registry.invalidate_session_skills(
        engine.session_manager.sandbox_skill_root(session_id)
    )

    engine.chat.emit_partner_skill_installed(
        session_id,
        name=result.name,
        file_count=result.file_count,
    )
    return result


@session_skills_router.post(
    "/{session_id}/skills:upload",
    response_model=SessionSkillUploadResult,
)
def upload_session_skill(
    session_id: str,
    body: SessionSkillUploadRequest,
    user_id: str = Depends(get_current_user_id),
    engine: Engine = Depends(get_engine),
):
    return _upload_session_skill(session_id, body, user_id, engine)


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
    with engine._scoped_registry_token(session_id, _registry_token(auth)):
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
    with engine._scoped_registry_token(session_id, _registry_token(auth)):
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
    with engine._scoped_registry_token(session_id, _registry_token(auth)):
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
    with engine._scoped_registry_token(session_id, _registry_token(auth)):
        try:
            return await service.run_skill_tool(
                session_id, body.skill, body.tool, body.args
            )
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
def install_skill(
    session_id: str,
    body: PartnerSkillInstallRequest,
    user_id: str = Depends(get_current_user_id),
    engine: Engine = Depends(get_engine),
):
    return _upload_session_skill(session_id, body, user_id, engine)


@session_skills_router.post("/{session_id}/skills:resync")
def resync_skills(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
    engine: Engine = Depends(get_engine),
):
    session = engine.get_session(session_id)
    if session is None:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")

    result = engine.resync_session_skills(session_id)
    if not getattr(engine, "_skill_source_paths", ()):
        return {"detail": "no skill source configured", **result}
    return result
