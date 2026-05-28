"""Prod workspaces routes."""

from __future__ import annotations

import os
from pathlib import Path
import re
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
import httpx
from pydantic import BaseModel, Field
import yaml

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_agent_platform_service, get_current_auth

router = APIRouter(prefix="/api/prod_workspaces", tags=["prod-workspaces"])

try:
    from pypinyin import Style, lazy_pinyin
except Exception:  # pragma: no cover - optional dependency
    Style = None
    lazy_pinyin = None


class WorkspaceCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=1000)


class WorkspaceIssueCreateRequest(BaseModel):
    title: str = Field(min_length=1)
    description: str | None = None
    priority: str | None = None
    status: str | None = None
    assignee: str | None = None
    assignee_id: str | None = None
    project: str | None = None


_ISSUE_PRIORITY_SET = {"urgent", "high", "medium", "low", "none"}
_ISSUE_STATUS_SET = {"backlog", "todo", "in_progress", "in_review", "done", "blocked", "cancelled"}


def _normalize_email(value: str | None) -> str:
    return (value or "").strip().lower()


def _resolve_repo_root() -> Path:
    return Path(__file__).resolve().parents[5]


def _resolve_oauth_config_path() -> Path:
    raw_path = (
        os.environ.get("OAUTH_CONFIG_YAML_PATH", "").strip()
        or os.environ.get("OAUTH_CONFIG_YAML_DEFAULT_PATH", "").strip()
    )
    if raw_path:
        path = Path(raw_path).expanduser()
    else:
        path = _resolve_repo_root() / "configs" / "oauth_config.yaml"
    if not path.is_absolute():
        path = (Path.cwd() / path).resolve()
    return path


def _read_mock_users() -> list[dict[str, Any]]:
    path = _resolve_oauth_config_path()
    if not path.exists():
        raise HTTPException(404, f"oauth config not found: {path}")
    try:
        raw = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    except yaml.YAMLError as exc:
        raise HTTPException(500, f"oauth config parse failed: {exc}") from exc
    if not isinstance(raw, dict):
        return []
    oauth = raw.get("oauth")
    if not isinstance(oauth, dict):
        return []
    users = oauth.get("mock_users")
    if not isinstance(users, list):
        return []

    items: list[dict[str, Any]] = []
    for item in users:
        if not isinstance(item, dict):
            continue
        sub = str(item.get("sub") or "").strip()
        if not sub:
            continue
        items.append(
            {
                "sub": sub,
                "email": str(item.get("email") or "").strip(),
                "name": str(item.get("name") or "").strip(),
                "preferred_username": str(item.get("preferred_username") or "").strip(),
                "picture": item.get("picture"),
            }
        )
    return items


def _find_mock_user_by_email(email: str) -> dict[str, Any] | None:
    target = _normalize_email(email)
    if not target:
        return None
    users = _read_mock_users()
    return next((item for item in users if _normalize_email(str(item.get("email") or "")) == target), None)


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


def _forward_query_params(request: Request, *, workspace_id: str) -> dict[str, Any]:
    params: dict[str, Any] = {}
    for key, value in request.query_params.multi_items():
        if key == "email":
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


def _resolve_user_token(email: str) -> str:
    normalized_email = _normalize_email(email)
    if not normalized_email:
        raise HTTPException(400, "email is required")
    user = _find_mock_user_by_email(normalized_email)
    if user is None:
        raise HTTPException(404, f"user not found for email: {normalized_email}")
    platform_service = get_agent_platform_service()
    record, _changed = platform_service.ensure_user_token_with_validation(
        email=normalized_email,
        name=str(user.get("name") or normalized_email),
        validate_interval_seconds=1800,
    )
    return record.token


@router.get("")
def list_user_workspaces(
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user_token = _resolve_user_token(email)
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
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user_token = _resolve_user_token(email)
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["workspace", "get", workspace_id, "--output", "json"],
        user_token=user_token,
    )
    return payload if isinstance(payload, dict) else {"data": payload}


@router.post("")
def create_user_workspace(
    body: WorkspaceCreateRequest,
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    name = body.name.strip()
    if not name:
        raise HTTPException(422, "name is required")
    user_token = _resolve_user_token(email)
    slug = _ensure_unique_workspace_slug(_workspace_slug_from_name(name), user_token)
    base_url = _multica_server_base_url()
    if not base_url:
        raise HTTPException(500, "MULTICA_SERVER_URL is required")
    payload = {
        "name": name,
        "slug": slug,
        "description": (body.description or "").strip(),
        "starter_issue": False,
    }
    with httpx.Client(timeout=20.0) as client:
        response = client.post(
            f"{base_url}/api/workspaces",
            headers={
                "Authorization": f"Bearer {user_token}",
                "Content-Type": "application/json",
            },
            json=payload,
        )
    if response.status_code >= 400:
        detail = response.text.strip() or f"create workspace failed ({response.status_code})"
        raise HTTPException(422, detail)
    data = response.json()
    if not isinstance(data, dict):
        return {"data": data}
    data.setdefault("slug", slug)
    return data


@router.get("/{workspace_id}/agents")
def list_workspace_agents(
    workspace_id: str,
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user_token = _resolve_user_token(email)
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["agent", "list", "--output", "json"],
        user_token=user_token,
    )
    items = payload if isinstance(payload, list) else payload.get("items", payload)
    if not isinstance(items, list):
        items = []
    return {"items": items}


@router.get("/{workspace_id}/members")
def list_workspace_members(
    workspace_id: str,
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user_token = _resolve_user_token(email)
    payload = _multica_api_json(
        user_token=user_token,
        method="GET",
        path=f"/api/workspaces/{workspace_id}/members",
    )
    items = payload if isinstance(payload, list) else _extract_list_payload(payload, "items", "members")
    return {"items": items}


@router.get("/{workspace_id}/issues/query")
def query_workspace_issues(
    workspace_id: str,
    email: str,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user_token = _resolve_user_token(email)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path="/api/issues",
        params=_forward_query_params(request, workspace_id=workspace_id),
    )


@router.get("/{workspace_id}/issues/grouped")
def query_workspace_grouped_issues(
    workspace_id: str,
    email: str,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user_token = _resolve_user_token(email)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path="/api/issues/grouped",
        params=_forward_query_params(request, workspace_id=workspace_id),
    )


@router.get("/{workspace_id}/issues/child-progress")
def query_workspace_child_issue_progress(
    workspace_id: str,
    email: str,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user_token = _resolve_user_token(email)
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
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user_token = _resolve_user_token(email)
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
    email: str,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user_token = _resolve_user_token(email)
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
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user_token = _resolve_user_token(email)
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
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user_token = _resolve_user_token(email)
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
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user_token = _resolve_user_token(email)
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
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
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
    assignee_id = (body.assignee_id or "").strip()
    if assignee and assignee_id:
        raise HTTPException(422, "assignee and assignee_id cannot both be set")

    user_token = _resolve_user_token(email)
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
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user_token = _resolve_user_token(email)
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
