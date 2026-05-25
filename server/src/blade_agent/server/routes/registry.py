"""Proxy routes for skill registry resources."""

from __future__ import annotations

from typing import Any
from urllib.parse import urlencode

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query

from blade_agent.host.skills.registry_url import normalized_registry_url, registry_enabled
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_registry_pat_for_user

router = APIRouter(tags=["registry"])

_TIMEOUT_SECONDS = 10

async def _proxy(target: str, *, registry_token: str | None = None) -> Any:
    registry_url = normalized_registry_url()
    if not registry_enabled(registry_url):
        raise HTTPException(503, "skill registry disabled")

    upstream_url = f"{registry_url}/api/{target}"
    timeout = httpx.Timeout(_TIMEOUT_SECONDS)

    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            headers = (
                {"Authorization": f"Bearer {registry_token}"}
                if registry_token
                else None
            )
            resp = await client.get(upstream_url, headers=headers)
            try:
                resp.raise_for_status()
            except httpx.HTTPStatusError as exc:
                raise HTTPException(exc.response.status_code, exc.response.text or "Upstream registry error") from exc

            data: Any
            try:
                data = resp.json()
            except ValueError as exc:
                raise HTTPException(502, "Invalid JSON response from registry") from exc
            return data
    except httpx.TimeoutException as exc:
        raise HTTPException(504, "Skill registry request timed out") from exc
    except httpx.RequestError as exc:
        raise HTTPException(502, "Failed to request skill registry") from exc


@router.get("/api-registry/resources")
@router.get("/api/registry/resources")
async def list_resources(
    type: str | None = Query(None),
    subtype: str | None = Query(None),
    limit: int = Query(200),
    offset: int = Query(0),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    params: dict[str, str] = {}
    if type:
        params["type"] = type
    if subtype:
        params["subtype"] = subtype
    params["limit"] = str(limit)
    params["offset"] = str(offset)
    return await _proxy(
        f"resources?{urlencode(params)}",
        registry_token=get_registry_pat_for_user(auth.user_id),
    )


@router.get("/api-registry/resources/{resource_id}")
@router.get("/api/registry/resources/{resource_id}")
async def get_resource(
    resource_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    return await _proxy(
        f"resources/{resource_id}",
        registry_token=get_registry_pat_for_user(auth.user_id),
    )


@router.get("/api-registry/skills/orgs")
@router.get("/api/registry/skills/orgs")
async def list_skill_orgs(
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    return await _proxy("skills/orgs", registry_token=get_registry_pat_for_user(auth.user_id))


@router.get("/api-registry/templates")
@router.get("/api/registry/templates")
async def list_templates(
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    return await _proxy("templates", registry_token=get_registry_pat_for_user(auth.user_id))


@router.get("/api-registry/templates/{type_key}/{subtype}")
@router.get("/api/registry/templates/{type_key}/{subtype}")
async def get_template(
    type_key: str,
    subtype: str,
    driver: str | None = Query(None),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    target = f"templates/{type_key}/{subtype}"
    if driver:
        target += f"?driver={driver}"
    return await _proxy(target, registry_token=get_registry_pat_for_user(auth.user_id))
