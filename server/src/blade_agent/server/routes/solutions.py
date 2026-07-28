"""Solution discovery routes."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from blade_agent.host.solutions import Solution, SolutionNotFound
from blade_agent.server.auth import AuthenticatedUser, is_platform_admin_claims
from blade_agent.server.deps import get_current_auth, get_engine, get_user_db
from blade_agent.server.solution_layout_builder import solution_has_layout

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/solutions", tags=["solutions"])


def _solution_to_manifest_subset(solution: Solution, roles: list[Any] | None = None) -> dict[str, Any]:
    visible_roles = roles if roles is not None else list(getattr(solution, "roles", ()))
    result = {
        "id": solution.id,
        "name": solution.name,
        "version": solution.version,
        "description": solution.description,
        "layout_type": solution.layout_type,
        "source": _solution_source(solution),
        "initial_message": solution.initial_message,
        "discoverable": getattr(solution, "discoverable", True),
        "data": getattr(solution, "data", None),
        "roles": [_role_to_dict(solution, role) for role in visible_roles],
    }
    preview = getattr(solution, "preview", None)
    if preview is not None:
        result["preview"] = preview
    if solution_has_layout(solution):
        result["layout"] = {
            "available": True,
            "source_dir": "layout",
            "entry": "index.ts",
            "export": "SolutionLayout",
        }
    return result


class EnsureFromRegistryRequest(BaseModel):
    registry_id: str  # 'org/name',如 'blade/smart_bid'


@router.post("/ensure-from-registry")
def ensure_solution_from_registry(
    req: EnsureFromRegistryRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, str]:
    """本地无此 solution 时,按 org/name 从 skill_registry 下载并热加载注册。

    返回本地 solution_id(= solution.yaml 的 id),前端据此建会话进对话页。
    """
    from blade_agent.host.solutions.remote_sync import (
        RemoteSolutionError,
        RemoteSolutionManifestError,
    )

    engine = get_engine()
    try:
        solution_id = engine.ensure_solution_from_registry(req.registry_id.strip())
    except RemoteSolutionManifestError as exc:
        # 方案包内容不合法是可预期的校验失败,按 422 返回,不要作为服务端故障上报监控。
        logger.warning(
            "invalid remote solution manifest: registry_id=%s field=%s value=%r",
            exc.registry_id,
            exc.field,
            exc.value,
        )
        raise HTTPException(422, exc.user_message) from exc
    except RemoteSolutionError as exc:
        raise HTTPException(502, str(exc)) from exc
    return {"solution_id": solution_id}


@router.get("")
def list_solutions(auth: AuthenticatedUser = Depends(get_current_auth)) -> dict[str, list[dict[str, Any]]]:
    engine = get_engine()
    registry = engine.reload_solution_registry()
    solutions = registry.list_all()
    if not _is_admin(auth):
        solutions = [solution for solution in solutions if getattr(solution, "discoverable", True)]
    return {
        "items": [
            _solution_to_manifest_subset(solution, _available_roles_for_user(auth.user_id, solution))
            for solution in solutions
        ]
    }


@router.get("/{solution_id}/biz-roles")
def list_solution_biz_roles(
    solution_id: str,
    user_id: str | None = Query(None),
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    solution = _get_solution(solution_id)
    target_user_id = user_id or auth.user_id
    if target_user_id != auth.user_id and not _is_admin(auth):
        raise HTTPException(403, "Admin required")
    roles = _available_roles_for_user(target_user_id, solution)
    return {
        "solution_id": solution.id,
        "user_id": target_user_id,
        "items": [_role_to_dict(solution, role) for role in roles],
    }


@router.get("/{solution_id}/files/{file_path:path}")
def get_solution_file(solution_id: str, file_path: str) -> PlainTextResponse:
    solution = _get_solution(solution_id)
    resolved = _resolve_solution_file_path(solution, file_path)
    try:
        media_type = "application/json" if resolved.suffix == ".json" else "text/plain"
        return PlainTextResponse(
            resolved.read_text(encoding="utf-8"),
            media_type=media_type,
        )
    except OSError as exc:
        raise HTTPException(404, f"solution file not found: {file_path}") from exc


def _get_solution(solution_id: str) -> Solution:
    engine = get_engine()
    try:
        return engine.solution_registry.get(solution_id)
    except SolutionNotFound as exc:
        raise HTTPException(404, str(exc)) from exc


def _role_to_dict(solution: Solution, role: Any) -> dict[str, Any]:
    result = {
        "id": role.id,
        "name": role.name,
        "description": getattr(role, "description", ""),
        "version": getattr(role, "version", ""),
        "layout_type": _effective_role_layout_type(solution, role),
        "initial_message": _effective_role_initial_message(solution, role),
    }
    preview = _effective_role_preview(solution, role)
    if preview is not None:
        result["preview"] = preview
    return result


def _effective_role_layout_type(solution: Solution, role: Any) -> str:
    if hasattr(solution, "effective_layout_type"):
        return solution.effective_layout_type(role.id)
    return getattr(role, "layout_type", None) or solution.layout_type or "default"


def _effective_role_initial_message(solution: Solution, role: Any) -> str | None:
    if hasattr(solution, "effective_initial_message"):
        return solution.effective_initial_message(role.id)
    role_message = getattr(role, "initial_message", None)
    return role_message if role_message is not None else getattr(solution, "initial_message", None)


def _effective_role_preview(solution: Solution, role: Any) -> dict[str, str] | None:
    if hasattr(solution, "effective_preview"):
        return solution.effective_preview(role.id)
    role_preview = getattr(role, "preview", None)
    return role_preview if role_preview is not None else getattr(solution, "preview", None)


def _available_roles_for_user(user_id: str, solution: Solution) -> list[Any]:
    roles = list(getattr(solution, "roles", ()))
    whitelist = get_user_db().get_biz_role_whitelist(user_id, solution.id)
    if whitelist is None:
        return roles
    allowed = set(whitelist)
    return [role for role in roles if role.id in allowed]


def _is_admin(auth: AuthenticatedUser) -> bool:
    email = ""
    if isinstance(auth.claims, dict):
        email = str(auth.claims.get("email") or "")
    return get_user_db().ensure_admin_from_env_or_bootstrap(
        auth.user_id,
        email=email,
        platform_admin=is_platform_admin_claims(auth.claims),
    )


def _solution_source(solution: Solution) -> str:
    try:
        solution.source_dir.relative_to(get_engine().user_solutions_root)
    except ValueError:
        return "builtin"
    return "personal"


def _resolve_solution_file_path(solution: Solution, file_path: str) -> Path:
    candidate = Path(file_path)
    if candidate.is_absolute():
        raise HTTPException(422, "solution file path must be relative")
    resolved = (solution.source_dir / candidate).resolve()
    try:
        resolved.relative_to(solution.source_dir)
    except ValueError as exc:
        raise HTTPException(
            422, "solution file path must stay within the solution"
        ) from exc
    if resolved.is_dir():
        raise HTTPException(404, f"solution file not found: {file_path}")
    return resolved


admin_router = APIRouter(prefix="/api/admin", tags=["admin"])


class AdminUpdateRequest(BaseModel):
    user_id: str


class BizRoleWhitelistRequest(BaseModel):
    biz_role_ids: list[str]


@admin_router.get("/admins")
def list_admins(auth: AuthenticatedUser = Depends(get_current_auth)):
    if not _is_admin(auth):
        raise HTTPException(403, "Admin required")
    return {"items": get_user_db().list_admins()}


@admin_router.post("/admins")
def grant_admin(body: AdminUpdateRequest, auth: AuthenticatedUser = Depends(get_current_auth)):
    if not _is_admin(auth):
        raise HTTPException(403, "Admin required")
    get_user_db().grant_admin(body.user_id)
    return {"ok": True}


@admin_router.delete("/admins/{user_id}")
def revoke_admin(user_id: str, auth: AuthenticatedUser = Depends(get_current_auth)):
    if not _is_admin(auth):
        raise HTTPException(403, "Admin required")
    try:
        get_user_db().revoke_admin(user_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return {"ok": True}


@admin_router.get("/users/{user_id}/solutions/{solution_id}/biz-roles")
def get_user_biz_role_whitelist(
    user_id: str,
    solution_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    if not _is_admin(auth):
        raise HTTPException(403, "Admin required")
    solution = _get_solution(solution_id)
    whitelist = get_user_db().get_biz_role_whitelist(user_id, solution.id)
    return {
        "user_id": user_id,
        "solution_id": solution.id,
        "biz_role_ids": whitelist,
        "default_all": whitelist is None,
    }


@admin_router.put("/users/{user_id}/solutions/{solution_id}/biz-roles")
def set_user_biz_role_whitelist(
    user_id: str,
    solution_id: str,
    body: BizRoleWhitelistRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    if not _is_admin(auth):
        raise HTTPException(403, "Admin required")
    solution = _get_solution(solution_id)
    valid_ids = {role.id for role in getattr(solution, "roles", ())}
    invalid = sorted(set(body.biz_role_ids) - valid_ids)
    if invalid:
        raise HTTPException(422, f"unknown biz_role_id(s): {', '.join(invalid)}")
    get_user_db().set_biz_role_whitelist(user_id, solution.id, body.biz_role_ids)
    return {"ok": True}
