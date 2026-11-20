"""Solution discovery routes."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any, cast

from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    HubSolutionRef,
    Solution,
    SolutionNotFound,
    SolutionRef,
    solution_ref_manifest_id,
    solution_ref_to_dict,
)
from blade_agent.server.auth import AuthenticatedUser, resolve_admin
from blade_agent.server.deps import (
    get_current_auth,
    get_engine,
    get_registry_pat_for_user,
    get_user_db,
)
from blade_agent.server.solution_layout_builder import solution_has_layout

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel, Field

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


class ReadLatestSolutionFileRequest(BaseModel):
    model_config = {"extra": "forbid"}
    solution_ref: BuiltinSolutionRef | HubSolutionRef = Field(
        discriminator="source"
    )
    file_path: str


@router.post("/ensure-from-registry")
def ensure_solution_from_registry(
    req: EnsureFromRegistryRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    """按 org/name 从 Hub 临时读取最新版元数据，不写入 BA 全局 Registry。

    返回 canonical solution_id、结构化 solution_ref，并暂时保留完整 Hub
    registry_id 作为旧 Web/SDK 的 wire 兼容字段；三者表达同一个 org/name。
    """
    from blade_agent.host.solutions.remote_sync import (
        InvalidSolutionRefError,
        RemoteSolutionError,
        RemoteSolutionManifestError,
        resolve_registry_coord,
    )

    engine = get_engine()
    staged_solution: Solution | None = None
    try:
        registry_id = resolve_registry_coord(req.registry_id.strip())
        solution, is_builtin = cast(
            tuple[Solution, bool],
            engine.solution_for_new_session(
                registry_id, viewer_token=_viewer_token(auth, registry_id)
            ),
        )
        staged_solution = solution
        if is_builtin:
            raise RemoteSolutionError("Hub 坐标不能解析为 BA 内置 Solution")
        if not isinstance(solution.ref, HubSolutionRef):
            raise RemoteSolutionError("Hub 返回的 Solution 缺少来源信息")
        roles = _available_roles_for_user(auth.user_id, solution, registry_id)
    except SolutionNotFound as exc:
        raise HTTPException(404, str(exc)) from exc
    except RemoteSolutionManifestError as exc:
        logger.warning(
            "invalid remote solution manifest: registry_id=%s field=%s value=%r",
            exc.registry_id,
            exc.field,
            exc.value,
        )
        raise HTTPException(422, exc.user_message) from exc
    except InvalidSolutionRefError as exc:
        raise HTTPException(422, str(exc)) from exc
    except RemoteSolutionError as exc:
        raise HTTPException(502, str(exc)) from exc
    finally:
        if staged_solution is not None:
            engine.release_staged_solution(staged_solution)
    return {
        "solution_id": solution.id,
        "registry_id": registry_id,
        "solution_ref": solution_ref_to_dict(solution.ref),
        "roles": [_role_to_dict(solution, role) for role in roles],
    }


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


@router.get("/{solution_id:path}/biz-roles")
def list_solution_biz_roles(
    solution_id: str,
    user_id: str | None = Query(None),
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    engine, solution, solution_scope_id, staged = _resolve_solution_for_roles(
        solution_id, viewer_token=_viewer_token(auth, solution_id)
    )
    try:
        target_user_id = user_id or auth.user_id
        if target_user_id != auth.user_id and not _is_admin(auth):
            raise HTTPException(403, "Admin required")
        roles = _available_roles_for_user(target_user_id, solution, solution_scope_id)
        return {
            "solution_id": solution.id,
            "registry_id": solution_scope_id,
            "user_id": target_user_id,
            "items": [_role_to_dict(solution, role) for role in roles],
        }
    finally:
        if staged:
            engine.release_staged_solution(solution)


@router.get("/{solution_id}/files/{file_path:path}")
def get_solution_file(solution_id: str, file_path: str) -> PlainTextResponse:
    solution = _get_solution(solution_id)
    return _read_solution_file(solution, file_path)


@router.post("/latest-file")
def read_latest_solution_file(
    body: ReadLatestSolutionFileRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> PlainTextResponse:
    """读取正式来源的最新文件；Hub 包只在本次请求内暂存。"""
    engine, solution, staged = _resolve_latest_solution(
        body.solution_ref, viewer_token=_viewer_token(auth, body.solution_ref)
    )
    try:
        return _read_solution_file(solution, body.file_path)
    finally:
        if staged:
            engine.release_staged_solution(solution)


def _read_solution_file(solution: Solution, file_path: str) -> PlainTextResponse:
    resolved = _resolve_solution_file_path(solution, file_path)
    try:
        media_type = "application/json" if resolved.suffix == ".json" else "text/plain"
        return PlainTextResponse(
            resolved.read_text(encoding="utf-8"),
            media_type=media_type,
        )
    except (FileNotFoundError, NotADirectoryError) as exc:
        raise HTTPException(404, f"solution file not found: {file_path}") from exc
    except PermissionError as exc:
        raise HTTPException(403, "无权读取方案文件") from exc
    except UnicodeDecodeError as exc:
        raise HTTPException(422, "方案文件无法按 UTF-8 文本读取") from exc
    except OSError as exc:
        logger.exception("Could not read solution file")
        raise HTTPException(500, "读取方案文件失败") from exc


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


def _available_roles_for_user(
    user_id: str,
    solution: Solution,
    solution_scope_id: str | None = None,
) -> list[Any]:
    roles = list(getattr(solution, "roles", ()))
    whitelist = get_user_db().get_biz_role_whitelist(
        user_id,
        solution_scope_id or solution.id,
    )
    if whitelist is None:
        return roles
    allowed = set(whitelist)
    return [role for role in roles if role.id in allowed]


def _viewer_token(auth: AuthenticatedUser, ref: SolutionRef | str) -> str | None:
    """当前用户的 Hub 凭证：远端方案只有他在 Hub 上看得到才下载。

    内置方案不取（取凭证可能同步查 API Key / 签发 PAT）；Hub 坐标总是 ``org/name``。
    """
    if isinstance(ref, BuiltinSolutionRef) or (isinstance(ref, str) and "/" not in ref):
        return None
    return get_registry_pat_for_user(auth.user_id, bearer_token=auth.token) or auth.token


def _resolve_solution_for_roles(
    solution_id: str,
    *,
    viewer_token: str | None,
) -> tuple[Any, Solution, str, bool]:
    """从内置或 Hub 读取角色元数据，并返回白名单使用的稳定作用域。"""
    from blade_agent.host.solutions.remote_sync import (
        InvalidSolutionRefError,
        RemoteSolutionError,
        RemoteSolutionManifestError,
    )

    engine = get_engine()
    try:
        solution, is_builtin = cast(
            tuple[Solution, bool],
            engine.solution_for_new_session(solution_id, viewer_token=viewer_token),
        )
    except SolutionNotFound as exc:
        raise HTTPException(404, str(exc)) from exc
    except RemoteSolutionManifestError as exc:
        raise HTTPException(422, exc.user_message) from exc
    except InvalidSolutionRefError as exc:
        raise HTTPException(422, str(exc)) from exc
    except RemoteSolutionError as exc:
        raise HTTPException(502, str(exc)) from exc
    solution_scope_id = (
        solution_ref_manifest_id(solution.ref)
        if solution.ref is not None
        else solution.id
    )
    return engine, solution, solution_scope_id, not is_builtin


def _resolve_latest_solution(
    solution_ref: SolutionRef,
    *,
    viewer_token: str | None,
) -> tuple[Any, Solution, bool]:
    """从结构化正式来源读取方案，并标记调用方是否负责释放暂存目录。"""
    from blade_agent.host.solutions.remote_sync import (
        InvalidSolutionRefError,
        RemoteSolutionError,
        RemoteSolutionManifestError,
    )

    engine = get_engine()
    try:
        solution, is_builtin = cast(
            tuple[Solution, bool],
            engine.solution_for_new_session(solution_ref, viewer_token=viewer_token),
        )
    except SolutionNotFound as exc:
        raise HTTPException(404, str(exc)) from exc
    except RemoteSolutionManifestError as exc:
        raise HTTPException(422, exc.user_message) from exc
    except InvalidSolutionRefError as exc:
        raise HTTPException(422, str(exc)) from exc
    except RemoteSolutionError as exc:
        raise HTTPException(502, str(exc)) from exc
    return engine, solution, not is_builtin


def _is_admin(auth: AuthenticatedUser) -> bool:
    return resolve_admin(get_user_db(), auth)


def _solution_source(solution: Solution) -> str:
    del solution
    return "builtin"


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


@admin_router.get("/users/{user_id}/solutions/{solution_id:path}/biz-roles")
def get_user_biz_role_whitelist(
    user_id: str,
    solution_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    if not _is_admin(auth):
        raise HTTPException(403, "Admin required")
    engine, solution, solution_scope_id, staged = _resolve_solution_for_roles(
        solution_id, viewer_token=_viewer_token(auth, solution_id)
    )
    try:
        whitelist = get_user_db().get_biz_role_whitelist(user_id, solution_scope_id)
        return {
            "user_id": user_id,
            "solution_id": solution.id,
            "registry_id": solution_scope_id,
            "biz_role_ids": whitelist,
            "default_all": whitelist is None,
        }
    finally:
        if staged:
            engine.release_staged_solution(solution)


@admin_router.put("/users/{user_id}/solutions/{solution_id:path}/biz-roles")
def set_user_biz_role_whitelist(
    user_id: str,
    solution_id: str,
    body: BizRoleWhitelistRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    if not _is_admin(auth):
        raise HTTPException(403, "Admin required")
    engine, solution, solution_scope_id, staged = _resolve_solution_for_roles(
        solution_id, viewer_token=_viewer_token(auth, solution_id)
    )
    try:
        valid_ids = {role.id for role in getattr(solution, "roles", ())}
        invalid = sorted(set(body.biz_role_ids) - valid_ids)
        if invalid:
            raise HTTPException(422, f"unknown biz_role_id(s): {', '.join(invalid)}")
        get_user_db().set_biz_role_whitelist(
            user_id,
            solution_scope_id,
            body.biz_role_ids,
        )
        return {"ok": True}
    finally:
        if staged:
            engine.release_staged_solution(solution)
