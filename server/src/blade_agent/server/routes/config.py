"""Runtime config endpoint — exposes server-side env vars to the frontend."""

from __future__ import annotations

import os
import time
from typing import Any

from fastapi import APIRouter, HTTPException
import httpx
from pydantic import BaseModel

from blade_agent.server.asr.factory import is_asr_enabled, resolve_asr_provider
from blade_agent.host.llm.config import EngineConfig, get_ssl_verify
from blade_agent.server.model_options import (
    ModelOption,
    build_model_options,
    choose_default_model,
    filter_allowed_model_ids,
)

router = APIRouter(prefix="/api/config", tags=["config"])
MODELS_CACHE_TTL_SECONDS = 600


class _ExtractedModels(BaseModel):
    ids: list[str]
    non_text_ids: set[str] = set()


class _ModelsCacheEntry(BaseModel):
    key: tuple[str, str, bool | str]
    models: _ExtractedModels | None
    expires_at: float


class RuntimeConfig(BaseModel):
    sentryDsn: str = ""
    posthogKey: str = ""
    posthogHost: str = ""
    asrEnabled: bool = False
    asrProvider: str = "volcengine"
    gisMapUrl: str = ""
    bladeOsPath: str = ""
    publicSharingEnabled: bool = False
    memoryEnabled: bool = False


class ModelsConfig(BaseModel):
    default: str = ""
    models: list[ModelOption] = []


_models_cache: _ModelsCacheEntry | None = None


def _clear_models_cache_for_tests() -> None:
    global _models_cache
    _models_cache = None


def _extract_model_ids(payload: Any) -> _ExtractedModels | None:
    if not isinstance(payload, dict):
        return None
    data = payload.get("data")
    if not isinstance(data, list):
        return None

    models: list[str] = []
    seen: set[str] = set()
    non_text_ids: set[str] = set()
    for item in data:
        model_id: str | None = None
        if isinstance(item, dict):
            raw_id = item.get("id")
            if isinstance(raw_id, str):
                model_id = raw_id.strip()
            if model_id and not _supports_text_input(item):
                non_text_ids.add(model_id)
                continue
        elif isinstance(item, str):
            model_id = item.strip()
        if model_id and model_id not in seen:
            seen.add(model_id)
            models.append(model_id)
    return _ExtractedModels(ids=models, non_text_ids=non_text_ids)


def _supports_text_input(item: dict[str, Any]) -> bool:
    input_modalities = _get_input_modalities(item)
    if input_modalities is None:
        return True
    if not isinstance(input_modalities, list):
        return True
    return any(modality == "text" for modality in input_modalities)


def _get_input_modalities(item: dict[str, Any]) -> Any:
    if "input" in item:
        return item.get("input")
    architecture = item.get("architecture")
    if not isinstance(architecture, dict):
        return None
    return architecture.get("input_modalities")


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
        memoryEnabled=True,
    )


@router.get("/models")
def get_models_config() -> ModelsConfig:
    global _models_cache
    config = EngineConfig()
    default_model = config.model.strip()
    if not config.base_url.strip():
        return _build_models_config(default_model, None)

    base_url = config.base_url.rstrip("/")
    api_key = config.api_key.strip()
    ssl_verify = get_ssl_verify()
    cache_key = (base_url, api_key, ssl_verify)
    now = time.monotonic()
    if (
        _models_cache is not None
        and _models_cache.key == cache_key
        and _models_cache.expires_at > now
    ):
        return _build_models_config(default_model, _models_cache.models)

    headers: dict[str, str] = {}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    try:
        response = httpx.get(
            f"{base_url}/models",
            headers=headers,
            timeout=5,
            verify=ssl_verify,
        )
        if response.status_code != 200:
            return _build_models_config(default_model, None)
        models = _extract_model_ids(response.json())
        if models is None:
            return _build_models_config(default_model, None)
        _models_cache = _ModelsCacheEntry(
            key=cache_key,
            models=models,
            expires_at=now + MODELS_CACHE_TTL_SECONDS,
        )
        return _build_models_config(default_model, models)
    except Exception:
        return _build_models_config(default_model, None)


def _build_models_config(
    default_model: str,
    models: _ExtractedModels | None,
) -> ModelsConfig:
    filtered_ids = filter_allowed_model_ids(models.ids if models is not None else [])
    default_is_not_text = models is not None and default_model in models.non_text_ids
    if not filtered_ids and default_model and not default_is_not_text:
        filtered_ids = filter_allowed_model_ids([default_model])
    if not filtered_ids:
        return ModelsConfig(default="", models=[])
    try:
        resolved_default = choose_default_model(default_model, filtered_ids)
    except ValueError as exc:
        raise HTTPException(500, str(exc)) from exc
    return ModelsConfig(default=resolved_default, models=build_model_options(filtered_ids))
