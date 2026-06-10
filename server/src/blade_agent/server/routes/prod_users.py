"""Prod users routes."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
import yaml

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_agent_platform_service, get_current_auth

router = APIRouter(prefix="/api/prod_users", tags=["prod-users"])


class TokenStatusRequest(BaseModel):
    users: list[dict[str, Any]]


class TokenRefreshRequest(BaseModel):
    user: dict[str, Any]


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
            ok, message, token_prefix = platform_service.check_cached_user_token(
                email=email,
            )
            items.append(
                {
                    "sub": sub,
                    "email": email,
                    "ok": bool(ok),
                    "changed": False,
                    "message": message,
                    "token_prefix": token_prefix,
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


@router.post("/token-refresh")
def refresh_prod_user_token(
    body: TokenRefreshRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _ = auth
    user = body.user
    email = str(user.get("email") or "").strip().lower()
    name = str(user.get("name") or "").strip()
    sub = str(user.get("sub") or "").strip()
    if not email:
        return {
            "sub": sub,
            "email": email,
            "ok": False,
            "changed": False,
            "message": "missing email",
        }
    try:
        record = get_agent_platform_service().repair_user_token(
            user_id=sub or None,
            email=email,
            name=name or email,
        )
        return {
            "sub": sub,
            "email": email,
            "ok": True,
            "changed": True,
            "message": "created",
            "token_prefix": record.token[:12],
        }
    except Exception as exc:
        return {
            "sub": sub,
            "email": email,
            "ok": False,
            "changed": False,
            "message": str(exc),
        }
