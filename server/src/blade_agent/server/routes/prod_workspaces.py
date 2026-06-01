"""Prod workspaces routes."""

from __future__ import annotations

import os
import re
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
import httpx
from pydantic import BaseModel, Field

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_agent_platform_service,
    get_current_auth,
    get_workspace_assistant_session_store,
)

router = APIRouter(prefix="/api/prod_workspaces", tags=["prod-workspaces"])

try:
    from pypinyin import Style, lazy_pinyin
except Exception:  # pragma: no cover - optional dependency
    Style = None
    lazy_pinyin = None


class WorkspaceCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=1000)
    member_user_ids: list[str] = Field(default_factory=list)


class WorkspaceIssueCreateRequest(BaseModel):
    title: str = Field(min_length=1)
    description: str | None = None
    priority: str | None = None
    status: str | None = None
    assignee: str | None = None
    assignee_type: str | None = None
    assignee_id: str | None = None
    project: str | None = None


class WorkspaceAssistantSessionUpsertRequest(BaseModel):
    biz_role_id: str = Field(min_length=1, max_length=128)
    session_id: str = Field(min_length=1, max_length=128)


_ISSUE_PRIORITY_SET = {"urgent", "high", "medium", "low", "none"}
_ISSUE_STATUS_SET = {"backlog", "todo", "in_progress", "in_review", "done", "blocked", "cancelled"}
_ISSUE_ASSIGNEE_TYPE_SET = {"member", "agent", "squad"}
_WORKSPACE_USER_TOKEN_CACHE: dict[tuple[str, str], str] = {}
_WORKSPACE_MEMBER_ROLE_SET = {"owner", "admin", "member"}


def _extract_list_payload(payload: Any, *candidate_keys: str) -> list[dict[str, Any]]:
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]
    if not isinstance(payload, dict):
        return []
    for key in candidate_keys:
        value = payload.get(key)
        if isinstance(value, list):
            return [item for item in value if isinstance(item, dict)]
    fallback = payload.get("items", payload)
    if isinstance(fallback, list):
        return [item for item in fallback if isinstance(item, dict)]
    return []


def _multica_server_base_url() -> str:
    return os.environ.get("MULTICA_SERVER_URL", "").strip().rstrip("/")


def _multica_system_token() -> str:
    token = os.environ.get("MULTICA_SYSTEM_TOKEN", "").strip()
    if not token:
        raise HTTPException(500, "MULTICA_SYSTEM_TOKEN is required")
    return token


def _multica_api_json(
    *,
    user_token: str,
    method: str,
    path: str,
    params: dict[str, Any] | None = None,
    json_body: Any | None = None,
) -> Any:
    base_url = _multica_server_base_url()
    if not base_url:
        raise HTTPException(500, "MULTICA_SERVER_URL is required")
    with httpx.Client(timeout=30.0) as client:
        response = client.request(
            method,
            f"{base_url}{path}",
            headers={
                "Authorization": f"Bearer {user_token}",
                "Content-Type": "application/json",
            },
            params=params,
            json=json_body,
        )
    if response.status_code >= 400:
        detail = response.text.strip() or f"multica api failed ({response.status_code})"
        raise HTTPException(response.status_code, detail)
    if not response.content:
        return {}
    try:
        return response.json()
    except ValueError as exc:
        raise HTTPException(502, f"multica api returned invalid JSON: {response.text[:400]}") from exc


def _multica_system_api_json(
    *,
    method: str,
    path: str,
    json_body: Any | None = None,
) -> Any:
    return _multica_api_json(
        user_token=_multica_system_token(),
        method=method,
        path=path,
        json_body=json_body,
    )


def _forward_query_params(request: Request, *, workspace_id: str) -> dict[str, Any]:
    params: dict[str, Any] = {}
    for key, value in request.query_params.multi_items():
        if key in {"email", "user"}:
            continue
        if key in params:
            current = params[key]
            if isinstance(current, list):
                current.append(value)
            else:
                params[key] = [current, value]
        else:
            params[key] = value
    params.setdefault("workspace_id", workspace_id)
    return params


def _workspace_slug_from_name(name: str) -> str:
    text = name.strip()
    if lazy_pinyin is not None and Style is not None:
        pinyin_parts = lazy_pinyin(text, style=Style.NORMAL)
        ascii_text = "_".join(part.strip().lower() for part in pinyin_parts if part.strip())
    else:
        ascii_text = text.lower()
    slug = re.sub(r"[^a-z0-9]+", "-", ascii_text).strip("-")
    slug = re.sub(r"-+", "-", slug)
    return slug or "workspace"


def _ensure_unique_workspace_slug(base_slug: str, user_token: str) -> str:
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["workspace", "list", "--output", "json"],
        user_token=user_token,
    )
    items = _extract_list_payload(payload, "workspaces", "data", "results")
    existing: set[str] = set()
    for item in items:
        slug = str(item.get("slug") or "").strip().lower()
        if slug:
            existing.add(slug)
    candidate = base_slug.strip().lower() or "workspace"
    if candidate not in existing:
        return candidate
    index = 1
    while True:
        next_slug = f"{candidate}-{index}"
        if next_slug not in existing:
            return next_slug
        index += 1


def _resolve_user_token_from_auth(auth: AuthenticatedUser) -> str:
    return _resolve_multica_user_from_auth(auth).token


def _resolve_multica_user_from_auth(auth: AuthenticatedUser):
    email = ""
    if isinstance(auth.claims, dict):
        email = str(auth.claims.get("email") or "").strip().lower()
    platform_service = get_agent_platform_service()
    record, _changed = platform_service.ensure_user_token_with_validation(
        user_id=auth.user_id,
        email=email or None,
        name=auth.username,
        validate_interval_seconds=1800,
    )
    return record


def _prod_users_by_sub() -> dict[str, dict[str, Any]]:
    from blade_agent.server.routes.prod_users import _read_mock_users

    return {str(item.get("sub") or "").strip(): item for item in _read_mock_users()}


def _resolve_multica_user_from_prod_user(user: dict[str, Any]):
    email = str(user.get("email") or "").strip().lower()
    name = str(user.get("name") or user.get("preferred_username") or email).strip()
    if not email:
        raise HTTPException(422, "selected user is missing email")
    platform_service = get_agent_platform_service()
    record, _changed = platform_service.ensure_user_token_with_validation(
        email=email,
        name=name or email,
        validate_interval_seconds=1800,
    )
    return record


def _is_system_prod_user(user: dict[str, Any]) -> bool:
    values = [
        str(user.get("sub") or "").strip().lower(),
        str(user.get("name") or "").strip().lower(),
        str(user.get("preferred_username") or "").strip().lower(),
        str(user.get("email") or "").strip().lower(),
    ]
    return any(value in {"system", "system@bladeai.com"} for value in values)


def _is_current_auth_prod_user(user: dict[str, Any], auth: AuthenticatedUser) -> bool:
    auth_values = {
        str(auth.user_id or "").strip().lower(),
        str(auth.username or "").strip().lower(),
    }
    if isinstance(auth.claims, dict):
        auth_values.update(
            str(auth.claims.get(key) or "").strip().lower()
            for key in ("sub", "email", "name", "preferred_username")
        )
    auth_values.discard("")
    user_values = [
        str(user.get("sub") or "").strip().lower(),
        str(user.get("name") or "").strip().lower(),
        str(user.get("preferred_username") or "").strip().lower(),
        str(user.get("email") or "").strip().lower(),
    ]
    return any(value in auth_values for value in user_values if value)


def _selected_workspace_member_users(member_user_ids: list[str]) -> list[dict[str, Any]]:
    if not member_user_ids:
        return []
    users_by_sub = _prod_users_by_sub()
    selected: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw_id in member_user_ids:
        user_id = str(raw_id or "").strip()
        if not user_id or user_id in seen:
            continue
        seen.add(user_id)
        user = users_by_sub.get(user_id)
        if user is None:
            raise HTTPException(422, f"selected user not found: {user_id}")
        selected.append(user)
    return selected


def _add_workspace_member_with_system_token(
    *,
    workspace_id: str,
    user_id: str,
    role: str,
) -> Any:
    normalized_role = role.strip().lower()
    if normalized_role not in _WORKSPACE_MEMBER_ROLE_SET:
        raise HTTPException(422, f"invalid workspace member role: {role}")
    return _multica_system_api_json(
        method="POST",
        path=f"/api/system/workspaces/{workspace_id}/members",
        json_body={
            "user_id": user_id,
            "role": normalized_role,
        },
    )


def _workspace_identifier(payload: dict[str, Any], fallback_slug: str) -> str:
    for key in ("id", "workspace_id", "slug"):
        value = str(payload.get(key) or "").strip()
        if value:
            return value
    return fallback_slug


def _resolve_user_token_for_workspace(workspace_id: str, *, auth: AuthenticatedUser) -> str:
    cache_key = (auth.user_id, workspace_id)
    cached = _WORKSPACE_USER_TOKEN_CACHE.get(cache_key)
    if cached:
        return cached

    auth_token = _resolve_user_token_from_auth(auth)
    platform_service = get_agent_platform_service()
    try:
        payload = platform_service.run_command_json(
            ["workspace", "get", workspace_id, "--output", "json"],
            user_token=auth_token,
        )
    except HTTPException as exc:
        raise HTTPException(404, f"workspace not found or current user cannot access it: {workspace_id}") from exc
    if isinstance(payload, dict) and str(payload.get("id") or "") == workspace_id:
        _WORKSPACE_USER_TOKEN_CACHE[cache_key] = auth_token
        return auth_token
    raise HTTPException(404, f"workspace not found or current user cannot access it: {workspace_id}")


@router.get("")
def list_user_workspaces(
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_from_auth(auth)
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["workspace", "list", "--output", "json"],
        user_token=user_token,
    )
    items = payload if isinstance(payload, list) else payload.get("items", payload)
    if not isinstance(items, list):
        items = []
    return {"items": items}


@router.get("/{workspace_id}")
def get_user_workspace(
    workspace_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["workspace", "get", workspace_id, "--output", "json"],
        user_token=user_token,
    )
    return payload if isinstance(payload, dict) else {"data": payload}


@router.post("")
def create_user_workspace(
    body: WorkspaceCreateRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    name = body.name.strip()
    if not name:
        raise HTTPException(422, "name is required")
    owner = _resolve_multica_user_from_auth(auth)
    system_token = _multica_system_token()
    slug = _ensure_unique_workspace_slug(_workspace_slug_from_name(name), system_token)
    description = (body.description or "").strip()
    data = _multica_system_api_json(
        method="POST",
        path="/api/workspaces",
        json_body={
            "name": name,
            "slug": slug,
            "description": description,
            "starter_issue": False,
        },
    )
    if not isinstance(data, dict):
        raise HTTPException(502, "create workspace returned invalid payload")
    data.setdefault("slug", slug)
    workspace_identifier = _workspace_identifier(data, slug)
    _add_workspace_member_with_system_token(
        workspace_id=workspace_identifier,
        user_id=owner.user_id,
        role="owner",
    )
    owner_id = str(owner.user_id)
    for member in _selected_workspace_member_users(body.member_user_ids):
        if _is_system_prod_user(member) or _is_current_auth_prod_user(member, auth):
            continue
        record = _resolve_multica_user_from_prod_user(member)
        if str(record.user_id) == owner_id:
            continue
        _add_workspace_member_with_system_token(
            workspace_id=workspace_identifier,
            user_id=record.user_id,
            role="member",
        )
    return data


@router.get("/{workspace_id}/agents")
def list_workspace_agents(
    workspace_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["agent", "list", "--workspace-id", workspace_id, "--output", "json"],
        user_token=user_token,
    )
    items = payload if isinstance(payload, list) else payload.get("items", payload)
    if not isinstance(items, list):
        items = []
    return {"items": items}


@router.get("/{workspace_id}/members")
def list_workspace_members(
    workspace_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["workspace", "member", "list", workspace_id, "--output", "json"],
        user_token=user_token,
    )
    items = payload if isinstance(payload, list) else _extract_list_payload(payload, "items", "members")
    return {"items": items}


@router.get("/{workspace_id}/assistant-session")
def get_workspace_assistant_session(
    workspace_id: str,
    biz_role_id: str = "multica_assistant",
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _resolve_user_token_for_workspace(workspace_id, auth=auth)
    role_id = biz_role_id.strip()
    if not role_id:
        raise HTTPException(422, "biz_role_id is required")
    store = get_workspace_assistant_session_store()
    return store.get_session(
        user_id=auth.user_id,
        workspace_id=workspace_id,
        biz_role_id=role_id,
    )


@router.put("/{workspace_id}/assistant-session")
def upsert_workspace_assistant_session(
    workspace_id: str,
    body: WorkspaceAssistantSessionUpsertRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _resolve_user_token_for_workspace(workspace_id, auth=auth)
    store = get_workspace_assistant_session_store()
    return store.upsert_session(
        user_id=auth.user_id,
        workspace_id=workspace_id,
        biz_role_id=body.biz_role_id.strip(),
        session_id=body.session_id.strip(),
    )


@router.get("/{workspace_id}/issues/query")
def query_workspace_issues(
    workspace_id: str,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path="/api/issues",
        params=_forward_query_params(request, workspace_id=workspace_id),
    )


@router.get("/{workspace_id}/issues/grouped")
def query_workspace_grouped_issues(
    workspace_id: str,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path="/api/issues/grouped",
        params=_forward_query_params(request, workspace_id=workspace_id),
    )


@router.get("/{workspace_id}/issues/child-progress")
def query_workspace_child_issue_progress(
    workspace_id: str,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path="/api/issues/child-progress",
        params=_forward_query_params(request, workspace_id=workspace_id),
    )


@router.get("/{workspace_id}/issues/{issue_id}")
def get_workspace_issue(
    workspace_id: str,
    issue_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path=f"/api/issues/{issue_id}",
        params={"workspace_id": workspace_id},
    )


@router.put("/{workspace_id}/issues/{issue_id}")
async def update_workspace_issue(
    workspace_id: str,
    issue_id: str,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    body = await request.json()
    return _multica_api_json(
        user_token=user_token,
        method="PUT",
        path=f"/api/issues/{issue_id}",
        params={"workspace_id": workspace_id},
        json_body=body,
    )


@router.get("/{workspace_id}/issues/{issue_id}/timeline")
def get_workspace_issue_timeline(
    workspace_id: str,
    issue_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path=f"/api/issues/{issue_id}/timeline",
        params={"workspace_id": workspace_id},
    )


@router.get("/{workspace_id}/issues/{issue_id}/task-runs")
def get_workspace_issue_task_runs(
    workspace_id: str,
    issue_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path=f"/api/issues/{issue_id}/task-runs",
        params={"workspace_id": workspace_id},
    )


@router.get("/{workspace_id}/issues/{issue_id}/usage")
def get_workspace_issue_usage(
    workspace_id: str,
    issue_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path=f"/api/issues/{issue_id}/usage",
        params={"workspace_id": workspace_id},
    )


@router.post("/{workspace_id}/issues")
def create_workspace_issue(
    workspace_id: str,
    body: WorkspaceIssueCreateRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    title = body.title.strip()
    if not title:
        raise HTTPException(422, "title is required")
    priority = (body.priority or "").strip().lower()
    if priority and priority not in _ISSUE_PRIORITY_SET:
        raise HTTPException(422, "invalid priority")
    status = (body.status or "").strip().lower()
    if status and status not in _ISSUE_STATUS_SET:
        raise HTTPException(422, "invalid status")
    assignee = (body.assignee or "").strip()
    assignee_type = (body.assignee_type or "").strip().lower()
    assignee_id = (body.assignee_id or "").strip()
    if assignee and assignee_id:
        raise HTTPException(422, "assignee and assignee_id cannot both be set")
    if assignee_type and assignee_type not in _ISSUE_ASSIGNEE_TYPE_SET:
        raise HTTPException(422, "invalid assignee_type")
    if assignee_type and not assignee_id:
        raise HTTPException(422, "assignee_type requires assignee_id")

    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    platform_service = get_agent_platform_service()
    args = [
        "issue",
        "create",
        "--workspace-id",
        workspace_id,
        "--title",
        title,
        "--output",
        "json",
    ]
    description = (body.description or "").strip()
    if description:
        args.extend(["--description", description])
    if priority:
        args.extend(["--priority", priority])
    if status:
        args.extend(["--status", status])
    if assignee_id:
        args.extend(["--assignee-id", assignee_id])
    elif assignee:
        args.extend(["--assignee", assignee])
    project = (body.project or "").strip()
    if project:
        args.extend(["--project", project])

    payload = platform_service.run_command_json(args, user_token=user_token)
    return payload if isinstance(payload, dict) else {"data": payload}


@router.get("/{workspace_id}/issues")
def list_workspace_issues(
    workspace_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["issue", "list", "--workspace-id", workspace_id, "--output", "json"],
        user_token=user_token,
    )
    items = _extract_list_payload(payload, "issues", "data", "results")

    workspace_payload = platform_service.run_command_json(
        ["workspace", "get", workspace_id, "--output", "json"],
        user_token=user_token,
    )
    workspace_slug = ""
    if isinstance(workspace_payload, dict):
        workspace_slug = str(workspace_payload.get("slug") or "").strip()
    base_url = _multica_server_base_url()
    if workspace_slug and base_url:
        for item in items:
            issue_id = str(item.get("id") or item.get("issue_id") or "").strip()
            if not issue_id:
                continue
            item["issue_url"] = f"{base_url}/{workspace_slug}/issues/{issue_id}"
    return {"items": items}
