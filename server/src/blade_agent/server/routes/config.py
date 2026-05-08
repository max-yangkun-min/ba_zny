"""Runtime config endpoint — exposes server-side env vars to the frontend."""

from __future__ import annotations

import os
from typing import Any

from fastapi import APIRouter
import httpx
from pydantic import BaseModel

from blade_agent.server.asr.factory import is_asr_enabled, resolve_asr_provider
from blade_agent.host.llm.config import EngineConfig, get_ssl_verify

router = APIRouter(prefix="/api/config", tags=["config"])


class RuntimeConfig(BaseModel):
    sentryDsn: str = ""
    posthogKey: str = ""
    posthogHost: str = ""
    asrEnabled: bool = False
    asrProvider: str = "volcengine"
    gisMapUrl: str = ""
    bladeOsPath: str = ""
    publicSharingEnabled: bool = False


class ModelsConfig(BaseModel):
    default: str = ""
    models: list[str] = []


def _extract_model_ids(payload: Any) -> list[str]:
    if not isinstance(payload, dict):
        return []
    data = payload.get("data")
    if not isinstance(data, list):
        return []

    models: list[str] = []
    seen: set[str] = set()
    for item in data:
        model_id: str | None = None
        if isinstance(item, dict):
            raw_id = item.get("id")
            if isinstance(raw_id, str):
                model_id = raw_id.strip()
        elif isinstance(item, str):
            model_id = item.strip()
        if model_id and model_id not in seen:
            seen.add(model_id)
            models.append(model_id)
    return models


@router.get("")
def get_runtime_config() -> RuntimeConfig:
    provider = resolve_asr_provider()
    return RuntimeConfig(
        sentryDsn=os.environ.get("SENTRY_DSN", ""),
        posthogKey=os.environ.get("POSTHOG_KEY", ""),
        posthogHost=os.environ.get("POSTHOG_HOST", ""),
        asrEnabled=is_asr_enabled(provider),
        asrProvider=provider,
        gisMapUrl=os.environ.get("BLADE_GIS_MAP_URL", ""),
        bladeOsPath=os.environ.get("BLADE_OS_PATH", ""),
        publicSharingEnabled=os.environ.get("BLADE_PUBLIC_SHARING", "").lower()
        == "true",
    )


@router.get("/models")
def get_models_config() -> ModelsConfig:
    config = EngineConfig()
    default_model = config.model.strip()
    if not config.base_url.strip():
        return ModelsConfig(default=default_model, models=[])

    headers: dict[str, str] = {}
    if config.api_key.strip():
        headers["Authorization"] = f"Bearer {config.api_key.strip()}"

    try:
        response = httpx.get(
            f"{config.base_url.rstrip('/')}/models",
            headers=headers,
            timeout=5,
            verify=get_ssl_verify(),
        )
        if response.status_code != 200:
            return ModelsConfig(default=default_model, models=[])
        return ModelsConfig(default=default_model, models=_extract_model_ids(response.json()))
    except Exception:
        return ModelsConfig(default=default_model, models=[])
