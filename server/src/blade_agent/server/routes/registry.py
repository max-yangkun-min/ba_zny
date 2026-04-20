"""Proxy routes for skill registry resources."""

from __future__ import annotations

from typing import Any
from urllib.parse import urlencode

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query

from blade_agent.host.skills.registry_url import normalized_registry_url, registry_enabled
from blade_agent.server.deps import get_current_user_id

router = APIRouter(tags=["registry"])

_TIMEOUT_SECONDS = 10

async def _proxy(target: str) -> Any:
    registry_url = normalized_registry_url()
    if not registry_enabled(registry_url):
        raise HTTPException(503, "skill registry disabled")

    upstream_url = f"{registry_url}/api/{target}"
    timeout = httpx.Timeout(_TIMEOUT_SECONDS)

    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.get(upstream_url)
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
    _user_id: str = Depends(get_current_user_id),
):
    params: dict[str, str] = {}
    if type:
        params["type"] = type
    if subtype:
        params["subtype"] = subtype
    params["limit"] = str(limit)
    params["offset"] = str(offset)
    return await _proxy(f"resources?{urlencode(params)}")


@router.get("/api-registry/resources/{resource_id}")
@router.get("/api/registry/resources/{resource_id}")
async def get_resource(
    resource_id: str,
    _user_id: str = Depends(get_current_user_id),
):
    return await _proxy(f"resources/{resource_id}")


@router.get("/api-registry/skills/orgs")
@router.get("/api/registry/skills/orgs")
async def list_skill_orgs(
    _user_id: str = Depends(get_current_user_id),
):
    return await _proxy("skills/orgs")


@router.get("/api-registry/templates")
@router.get("/api/registry/templates")
async def list_templates(
    _user_id: str = Depends(get_current_user_id),
):
    return await _proxy("templates")


@router.get("/api-registry/templates/{type_key}/{subtype}")
@router.get("/api/registry/templates/{type_key}/{subtype}")
async def get_template(
    type_key: str,
    subtype: str,
    driver: str | None = Query(None),
    _user_id: str = Depends(get_current_user_id),
):
    target = f"templates/{type_key}/{subtype}"
    if driver:
        target += f"?driver={driver}"
    return await _proxy(target)
