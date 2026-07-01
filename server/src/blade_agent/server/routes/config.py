"""Runtime config endpoint — exposes server-side env vars to the frontend."""

from __future__ import annotations

import os

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server.asr.factory import is_asr_enabled, resolve_asr_provider
from blade_agent.host.checkpoints import is_file_checkpoints_enabled
from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.llm.model_capabilities import (
    ExtractedModels,
    clear_model_capabilities_cache_for_tests,
    fetch_model_capabilities,
)
from blade_agent.server.model_options import (
    ModelOption,
    build_model_options,
    choose_default_model,
    filter_allowed_model_ids,
)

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
    memoryEnabled: bool = False
    checkpointsEnabled: bool = False


class ModelsConfig(BaseModel):
    default: str = ""
    models: list[ModelOption] = Field(default_factory=list)


def _clear_models_cache_for_tests() -> None:
    clear_model_capabilities_cache_for_tests()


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
        checkpointsEnabled=is_file_checkpoints_enabled(),
    )


@router.get("/models")
def get_models_config() -> ModelsConfig:
    config = EngineConfig()
    default_model = config.model.strip()
    if default_model.lower() == "auto":
        default_model = config._resolve_auto_model()
    if not config.base_url.strip():
        return _build_models_config(default_model, None, supports_vision=config.supports_vision)

    models = fetch_model_capabilities(
        base_url=config.base_url,
        api_key=config.api_key.strip(),
    )
    return _build_models_config(default_model, models, supports_vision=config.supports_vision)


def _build_models_config(
    default_model: str,
    models: ExtractedModels | None,
    *,
    supports_vision: bool = True,
) -> ModelsConfig:
    filtered_ids = filter_allowed_model_ids(models.ids if models is not None else [])
    default_is_not_text = models is not None and default_model in models.non_text_ids
    input_modalities_by_id = models.input_modalities_by_id if models is not None else {}
    if not filtered_ids and default_model and not default_is_not_text:
        filtered_ids = filter_allowed_model_ids([default_model])
    if not filtered_ids:
        return ModelsConfig(default="", models=[])
    try:
        resolved_default = choose_default_model(default_model, filtered_ids)
    except ValueError as exc:
        raise HTTPException(500, str(exc)) from exc
    return ModelsConfig(
        default=resolved_default,
        models=build_model_options(
            filtered_ids,
            input_modalities_by_id,
            supports_vision=supports_vision,
        ),
    )
