"""Prod users routes."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
import yaml

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_agent_platform_service, get_current_auth

router = APIRouter(prefix="/api/prod_users", tags=["prod-users"])


class TokenStatusRequest(BaseModel):
    users: list[dict[str, Any]]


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


@router.get("")
def list_prod_users(
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    return {"items": _read_mock_users()}


@router.post("/token-status")
def check_prod_user_token_status(
    body: TokenStatusRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    platform_service = get_agent_platform_service()
    items: list[dict[str, Any]] = []
    for user in body.users:
        email = str(user.get("email") or "").strip().lower()
        name = str(user.get("name") or "").strip()
        sub = str(user.get("sub") or "").strip()
        if not email:
            items.append(
                {
                    "sub": sub,
                    "email": email,
                    "ok": False,
                    "changed": False,
                    "message": "missing email",
                }
            )
            continue
        try:
            _, changed = platform_service.ensure_user_token_with_validation(
                email=email,
                name=name or email,
                validate_interval_seconds=1800,
            )
            items.append(
                {
                    "sub": sub,
                    "email": email,
                    "ok": True,
                    "changed": bool(changed),
                    "message": "updated" if changed else "ok",
                }
            )
        except Exception as exc:
            items.append(
                {
                    "sub": sub,
                    "email": email,
                    "ok": False,
                    "changed": False,
                    "message": str(exc),
                }
            )
    return {"items": items}


@router.get("/workspaces")
def list_user_workspaces(
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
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
    payload = platform_service.run_command_json(
        ["workspace", "list", "--output", "json"],
        user_token=record.token,
    )
    items = payload if isinstance(payload, list) else payload.get("items", payload)
    if not isinstance(items, list):
        items = []
    return {"items": items}


@router.get("/workspaces/{workspace_id}")
def get_user_workspace(
    workspace_id: str,
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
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
    payload = platform_service.run_command_json(
        ["workspace", "get", workspace_id, "--output", "json"],
        user_token=record.token,
    )
    return payload if isinstance(payload, dict) else {"data": payload}


@router.get("/workspaces/{workspace_id}/agents")
def list_workspace_agents(
    workspace_id: str,
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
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
    payload = platform_service.run_command_json(
        ["agent", "list", "--output", "json"],
        user_token=record.token,
    )
    items = payload if isinstance(payload, list) else payload.get("items", payload)
    if not isinstance(items, list):
        items = []
    return {"items": items}


@router.post("/workspaces/{workspace_id}/issues")
def create_workspace_issue(
    workspace_id: str,
    body: WorkspaceIssueCreateRequest,
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    normalized_email = _normalize_email(email)
    if not normalized_email:
        raise HTTPException(400, "email is required")
    user = _find_mock_user_by_email(normalized_email)
    if user is None:
        raise HTTPException(404, f"user not found for email: {normalized_email}")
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

    platform_service = get_agent_platform_service()
    record, _changed = platform_service.ensure_user_token_with_validation(
        email=normalized_email,
        name=str(user.get("name") or normalized_email),
        validate_interval_seconds=1800,
    )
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

    payload = platform_service.run_command_json(args, user_token=record.token)
    return payload if isinstance(payload, dict) else {"data": payload}


@router.get("/workspaces/{workspace_id}/issues")
def list_workspace_issues(
    workspace_id: str,
    email: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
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
    payload = platform_service.run_command_json(
        ["issue", "list", "--workspace-id", workspace_id, "--output", "json"],
        user_token=record.token,
    )
    items = payload if isinstance(payload, list) else payload.get("items", payload)
    if not isinstance(items, list):
        items = []
    return {"items": items}
