"""Runtime config endpoint — exposes server-side env vars to the frontend."""

from __future__ import annotations

import os
from collections.abc import Callable
from typing import cast

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server.asr.factory import is_asr_enabled, resolve_asr_provider
from blade_agent.server import deps
from blade_agent.host.checkpoints import is_file_checkpoints_enabled
from blade_agent.host.llm.config import EngineConfig, LLMProfile
from blade_agent.host.llm.compat import resolve_compat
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
    parse_model_aliases,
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
    thinkingAvailable: bool = False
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
    try:
        engine = deps.get_engine()
        config = engine._config
        profile = getattr(engine, "_profile", None)
        backend = getattr(profile, "backend", config.llm_backend)
        configured_profiles = getattr(engine, "configured_model_profiles", None)
    except AssertionError:
        # Unit tests and standalone callers may use this helper before app startup.
        config = EngineConfig()
        backend = config.llm_backend
        configured_profiles = None
    if callable(configured_profiles):
        profiles = cast(
            Callable[[], tuple[LLMProfile, ...]], configured_profiles
        )()
        model_ids = filter_allowed_model_ids(
            [profile.model for profile in profiles if profile.model.strip()]
        )
        aliases = parse_model_aliases()
        options = [
            ModelOption(
                id=profile.model,
                label=aliases.get(profile.model, profile.model),
                inputModalities=(
                    ["text", "image"] if profile.supports_vision else ["text"]
                ),
                supportsImage=profile.supports_vision,
                thinkingAvailable=(
                    resolve_compat(
                        profile.model,
                        profile.api_base,
                        profile.backend,
                        thinking_request_format=profile.thinking_request_format,
                    ).thinking_request_format
                    != "none"
                ),
            )
            for profile in profiles
            if profile.model in model_ids
        ]
        return ModelsConfig(
            default=config.model if config.model in model_ids else (model_ids[0] if model_ids else ""),
            thinkingAvailable=any(option.thinkingAvailable for option in options),
            models=options,
        )
    default_model = config.model.strip()
    if default_model.lower() == "auto":
        default_model = config._resolve_auto_model()
    if not config.base_url.strip():
        return _build_models_config(
            default_model,
            None,
            supports_vision=config.supports_vision,
            thinking_available=_thinking_available(config, backend),
        )

    models = fetch_model_capabilities(
        base_url=config.base_url,
        api_key=config.api_key.strip(),
        force_refresh=True,
    )
    return _build_models_config(
        default_model,
        models,
        supports_vision=config.supports_vision,
        thinking_available=_thinking_available(config, backend),
    )


def _thinking_available(config: EngineConfig, backend: str = "") -> bool:
    return (
        resolve_compat(
            config.model,
            config.base_url,
            backend,
            thinking_request_format=config.thinking_request_format,
        ).thinking_request_format
        != "none"
    )


def _build_models_config(
    default_model: str,
    models: ExtractedModels | None,
    *,
    supports_vision: bool = True,
    thinking_available: bool = False,
) -> ModelsConfig:
    filtered_ids = filter_allowed_model_ids(models.ids if models is not None else [])
    default_is_not_text = models is not None and default_model in models.non_text_ids
    input_modalities_by_id = models.input_modalities_by_id if models is not None else {}
    if not filtered_ids and default_model and not default_is_not_text:
        filtered_ids = filter_allowed_model_ids([default_model])
    if not filtered_ids:
        return ModelsConfig(
            default="",
            thinkingAvailable=thinking_available,
            models=[],
        )
    try:
        resolved_default = choose_default_model(default_model, filtered_ids)
    except ValueError as exc:
        raise HTTPException(500, str(exc)) from exc
    return ModelsConfig(
        default=resolved_default,
        thinkingAvailable=thinking_available,
        models=build_model_options(
            filtered_ids,
            input_modalities_by_id,
            supports_vision=supports_vision,
            thinking_available=thinking_available,
        ),
    )
