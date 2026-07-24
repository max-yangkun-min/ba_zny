"""Proxy the current user's effective Blade OAuth configuration."""

from __future__ import annotations

from typing import Any

import httpx
from fastapi import APIRouter, Depends, HTTPException

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.auth_setup import get_auth
from blade_agent.server.deps import get_current_auth

router = APIRouter(tags=["user-config"])

_TIMEOUT = httpx.Timeout(5.0)


async def _load_effective_config(auth: AuthenticatedUser) -> dict[str, Any]:
    token = auth.token.strip()
    if not token:
        raise HTTPException(502, "User configuration token unavailable")

    endpoint = get_auth().config.oauth.internal_endpoint.rstrip("/")
    try:
        async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
            response = await client.get(
                f"{endpoint}/api/v1/config/me",
                headers={"Authorization": f"Bearer {token}"},
            )
    except httpx.TimeoutException as exc:
        raise HTTPException(504, "User configuration request timed out") from exc
    except httpx.RequestError as exc:
        raise HTTPException(502, "Failed to request user configuration") from exc

    if response.status_code >= 400:
        raise HTTPException(502, "User configuration service rejected the request")

    try:
        payload = response.json()
    except ValueError as exc:
        raise HTTPException(502, "Invalid user configuration response") from exc
    if not isinstance(payload, dict):
        raise HTTPException(502, "Invalid user configuration response")
    return payload


@router.get("/api/users/me/config/{key}")
async def get_user_config_value(
    key: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    config = await _load_effective_config(auth)
    if key not in config:
        raise HTTPException(404, "User configuration key not found")
    return {"key": key, "value": config[key]}

