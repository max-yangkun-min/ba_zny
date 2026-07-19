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
    clear_model_capability_overrides,
    fetch_model_capabilities,
)
from blade_agent.server.model_options import (
    ModelOption,
    build_model_options,
    choose_default_model,
    parse_model_aliases,
)
from blade_agent.server.model_catalog import resolve_platform_default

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


def _clear_model_capability_overrides_for_tests() -> None:
    clear_model_capability_overrides()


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
    engine = None
    try:
        engine = deps.get_engine()
        config = engine._config
        profile = getattr(engine, "_profile", None)
        backend = getattr(profile, "backend", config.llm_backend)
        configured_profiles = getattr(engine, "configured_model_profiles", None)
    except AssertionError:
        # Unit tests and standalone callers may use this helper before app startup.
        config = EngineConfig()
        profile = None
        backend = config.llm_backend
        configured_profiles = None
    try:
        if engine is not getattr(deps, "_engine", None):
            raise AssertionError("standalone engine")
        store = deps.get_runtime_model_config_store()
        settings = store.load_settings(deps.get_startup_model_config())
        catalog = deps.get_model_catalog_service().get(settings)
        default_model, _ = resolve_platform_default(settings, catalog)
        models = catalog.as_extracted_models()
    except AssertionError:
        default_model = config.model.strip()
        if default_model.lower() == "auto":
            default_model = config._resolve_auto_model()
        models = fetch_model_capabilities(
            base_url=config.base_url,
            api_key=config.api_key.strip(),
        )
    profiles: tuple[LLMProfile, ...] = ()
    if callable(configured_profiles):
        profiles = cast(Callable[[], tuple[LLMProfile, ...]], configured_profiles)()
    if not config.base_url.strip():
        return _build_models_config(
            default_model,
            models,
            supports_vision=config.supports_vision,
            thinking_available=_thinking_available(config, backend),
            profiles=profiles,
            base_profile=profile,
        )

    apply_discovered_models = getattr(
        engine, "apply_discovered_model_capabilities", None
    )
    if models is not None and callable(apply_discovered_models):
        apply_discovered_models(models)
    return _build_models_config(
        default_model,
        models,
        supports_vision=config.supports_vision,
        thinking_available=_thinking_available(config, backend),
        profiles=profiles,
        base_profile=profile,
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
    profiles: tuple[LLMProfile, ...] = (),
    base_profile: LLMProfile | None = None,
) -> ModelsConfig:
    model_ids = list(models.ids if models is not None else [])
    asr_ids = models.asr_ids if models is not None else set()
    input_modalities_by_id = dict(
        models.input_modalities_by_id if models is not None else {}
    )
    profiles_by_model = {
        profile.model: profile
        for profile in profiles
        if profile.model.strip() and profile.model not in asr_ids
    }
    for profile in profiles_by_model.values():
        if models is None and profile.model not in model_ids:
            model_ids.append(profile.model)
        if profile.model not in model_ids:
            continue
        input_modalities_by_id[profile.model] = (
            ["text", "image"] if profile.supports_vision else ["text"]
        )
    if not model_ids and default_model and default_model not in asr_ids:
        model_ids.append(default_model)
    if not model_ids:
        return ModelsConfig(
            default="",
            thinkingAvailable=thinking_available,
            models=[],
        )
    try:
        resolved_default = choose_default_model(default_model, model_ids)
    except ValueError as exc:
        raise HTTPException(500, str(exc)) from exc
    options = _apply_profile_options(
        build_model_options(
            model_ids,
            input_modalities_by_id,
            supports_vision=True,
            thinking_available=thinking_available,
        ),
        profiles_by_model,
        base_profile=base_profile,
    )
    return ModelsConfig(
        default=resolved_default,
        thinkingAvailable=any(option.thinkingAvailable for option in options),
        models=options,
    )


def _apply_profile_options(
    options: list[ModelOption],
    profiles_by_model: dict[str, LLMProfile],
    *,
    base_profile: LLMProfile | None,
) -> list[ModelOption]:
    aliases = parse_model_aliases()
    resolved: list[ModelOption] = []
    for option in options:
        profile = profiles_by_model.get(option.id)
        if profile is not None:
            resolved.append(
                ModelOption(
                    id=option.id,
                    label=aliases.get(option.id, option.id),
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
            )
            continue
        if base_profile is None:
            resolved.append(option)
            continue
        resolved.append(
            ModelOption(
                id=option.id,
                label=option.label,
                inputModalities=option.inputModalities,
                supportsImage=option.supportsImage,
                thinkingAvailable=(
                    resolve_compat(
                        option.id,
                        base_profile.api_base,
                        base_profile.backend,
                        thinking_request_format=base_profile.thinking_request_format,
                    ).thinking_request_format
                    != "none"
                ),
            )
        )
    return resolved
