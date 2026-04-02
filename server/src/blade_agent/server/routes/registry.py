"""Proxy routes for skill registry resources."""

from __future__ import annotations

from typing import Any
from urllib.parse import quote

import httpx
from fastapi import APIRouter, Depends, HTTPException

from blade_agent.core.skill_registry import SKILL_REGISTRY_URL
from blade_agent.server.deps import get_current_user_id

router = APIRouter(tags=["registry"])

_TIMEOUT_SECONDS = 10
_SECRETS_MASK = "***"

_SENSITIVE_KEYS = {
    "secrets_json",
    "secret",
    "password",
    "api_key",
    "api_token",
    "access_key",
    "private_key",
    "auth_token",
    "secret_key",
    "secret_access_key",
}


def _mask_secrets_json(payload: Any) -> Any:
    if isinstance(payload, dict):
        for key, value in payload.items():
            normalized_key = key.strip().lower().replace("-", "_")
            if normalized_key in _SENSITIVE_KEYS:
                payload[key] = _SECRETS_MASK
            elif normalized_key == "config_json" and isinstance(value, str):
                payload[key] = _mask_config_json_string(value)
            else:
                payload[key] = _mask_secrets_json(value)
        return payload
    if isinstance(payload, list):
        return [_mask_secrets_json(item) for item in payload]
    return payload


def _mask_config_json_string(value: str) -> str:
    """Parse a JSON string, redact sensitive fields inside, and re-serialize."""
    import json

    try:
        parsed = json.loads(value)
    except (json.JSONDecodeError, TypeError):
        return value
    masked = _mask_secrets_json(parsed)
    return json.dumps(masked, ensure_ascii=False)


async def _proxy(
    target: str,
) -> Any:
    upstream_url = f"{SKILL_REGISTRY_URL.rstrip('/')}/{target}"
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
            return _mask_secrets_json(data)
    except httpx.TimeoutException as exc:
        raise HTTPException(504, "Skill registry request timed out") from exc
    except httpx.RequestError as exc:
        raise HTTPException(502, "Failed to request skill registry") from exc


@router.get("/api-registry/tools/providers")
@router.get("/api/registry/tools/providers")
async def list_tool_providers(
    _user_id: str = Depends(get_current_user_id),
):
    return await _proxy("tools/providers")


@router.get("/api-registry/tools/providers/{provider_id}")
@router.get("/api/registry/tools/providers/{provider_id}")
async def get_tool_provider(
    provider_id: str,
    _user_id: str = Depends(get_current_user_id),
):
    return await _proxy(f"tools/providers/{quote(provider_id, safe='')}")


@router.get("/api-registry/data-sources")
@router.get("/api/registry/data-sources")
async def list_data_sources(
    _user_id: str = Depends(get_current_user_id),
):
    return await _proxy("data-sources")


@router.get("/api-registry/data-sources/{data_source_id}")
@router.get("/api/registry/data-sources/{data_source_id}")
async def get_data_source(
    data_source_id: str,
    _user_id: str = Depends(get_current_user_id),
):
    return await _proxy(f"data-sources/{quote(data_source_id, safe='')}")


@router.get("/api-registry/knowledge-bases")
@router.get("/api/registry/knowledge-bases")
async def list_knowledge_bases(
    _user_id: str = Depends(get_current_user_id),
):
    return await _proxy("knowledge-bases")


@router.get("/api-registry/knowledge-bases/{knowledge_base_id}")
@router.get("/api/registry/knowledge-bases/{knowledge_base_id}")
async def get_knowledge_base(
    knowledge_base_id: str,
    _user_id: str = Depends(get_current_user_id),
):
    return await _proxy(f"knowledge-bases/{quote(knowledge_base_id, safe='')}")


@router.get("/api-registry/agents")
@router.get("/api/registry/agents")
async def list_agents(
    _user_id: str = Depends(get_current_user_id),
):
    return await _proxy("agents")


@router.get("/api-registry/agents/{agent_id}")
@router.get("/api/registry/agents/{agent_id}")
async def get_agent(
    agent_id: str,
    _user_id: str = Depends(get_current_user_id),
):
    return await _proxy(f"agents/{quote(agent_id, safe='')}")
