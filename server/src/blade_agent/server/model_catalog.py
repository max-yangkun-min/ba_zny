"""Effective model catalog shared by public, admin and session creation paths."""

from __future__ import annotations

import threading
import time
from typing import Protocol
from dataclasses import dataclass

from blade_agent.host.llm.model_capabilities import ExtractedModels, fetch_model_capabilities

from .runtime_model_config import RuntimeModelSettings


class UserPreferenceStore(Protocol):
    def get_preference(self, user_id: str, key: str) -> str | None: ...

    def delete_preference(self, user_id: str, key: str) -> None: ...


@dataclass(frozen=True, slots=True)
class EffectiveModel:
    id: str
    input_modalities: tuple[str, ...] = ("text",)
    context_window: int = 0
    source: str = "gateway"
    overridden: bool = False

    @property
    def supports_vision(self) -> bool:
        return "image" in self.input_modalities


@dataclass(frozen=True, slots=True)
class EffectiveModelCatalog:
    models: tuple[EffectiveModel, ...]
    incomplete: bool = False
    stale: bool = False

    @property
    def ids(self) -> tuple[str, ...]:
        return tuple(item.id for item in self.models)

    def get(self, model_id: str | None) -> EffectiveModel | None:
        if not model_id:
            return None
        return next((item for item in self.models if item.id == model_id), None)

    def as_extracted_models(self) -> ExtractedModels:
        return ExtractedModels(
            ids=list(self.ids),
            input_modalities_by_id={
                item.id: list(item.input_modalities) for item in self.models
            },
            context_window_by_id={
                item.id: item.context_window
                for item in self.models
                if item.context_window > 0
            },
        )


class ModelCatalogService:
    def __init__(self, *, refresh_seconds: float = 30.0) -> None:
        self._refresh_seconds = refresh_seconds
        self._lock = threading.RLock()
        self._snapshots: dict[str, tuple[ExtractedModels, float, bool]] = {}

    def get(
        self,
        settings: RuntimeModelSettings,
        *,
        force_refresh: bool = False,
    ) -> EffectiveModelCatalog:
        config = settings.service_config
        key = config.base_url.rstrip("/")
        now = time.monotonic()
        with self._lock:
            cached = self._snapshots.get(key)
        should_refresh = bool(key) and (
            force_refresh
            or cached is None
            or now - cached[1] >= self._refresh_seconds
        )
        fetched: ExtractedModels | None = None
        if should_refresh:
            fetched = fetch_model_capabilities(
                base_url=config.base_url,
                api_key=config.api_key if settings.auth_mode == "fixed_key" else "",
            )
            if fetched is not None:
                with self._lock:
                    self._snapshots[key] = (fetched, now, False)
                cached = (fetched, now, False)
            elif cached is not None:
                # Keep serving the last good snapshot, but back off until the
                # next refresh interval instead of retrying on every request.
                cached = (cached[0], now, True)
                with self._lock:
                    self._snapshots[key] = cached
        capabilities = fetched or (cached[0] if cached is not None else None)
        return build_effective_catalog(
            settings,
            capabilities,
            incomplete=capabilities is None,
            stale=cached[2] if cached is not None else False,
        )

    def invalidate(self, base_url: str | None = None) -> None:
        with self._lock:
            if base_url is None:
                self._snapshots.clear()
            else:
                self._snapshots.pop(base_url.rstrip("/"), None)


def build_effective_catalog(
    settings: RuntimeModelSettings,
    capabilities: ExtractedModels | None,
    *,
    incomplete: bool = False,
    stale: bool = False,
) -> EffectiveModelCatalog:
    gateway_ids = set(capabilities.ids if capabilities is not None else ())
    asr_ids = capabilities.asr_ids if capabilities is not None else set()
    overrides = {item.model_id: item for item in settings.model_overrides}
    candidate_ids = gateway_ids | {
        item.model_id for item in settings.model_overrides if item.custom
    }
    if capabilities is None:
        configured = settings.admin_default_model_id
        startup = settings.service_config.model.strip()
        if configured:
            candidate_ids.add(configured)
        if startup and startup.lower() != "auto":
            candidate_ids.add(startup)

    models: list[EffectiveModel] = []
    for model_id in sorted(candidate_ids, key=lambda value: (value.casefold(), value)):
        if model_id in asr_ids:
            continue
        override = overrides.get(model_id)
        gateway_modalities = (
            capabilities.input_modalities_by_id.get(model_id, ["text"])
            if capabilities is not None
            else ["text"]
        )
        modalities = tuple(gateway_modalities or ["text"])
        if override is not None and override.supports_vision is not None:
            modalities = (
                ("text", "image") if override.supports_vision else ("text",)
            )
        context_window = (
            capabilities.context_window_by_id.get(model_id, 0)
            if capabilities is not None
            else 0
        )
        if settings.service_config.context_window > 0:
            context_window = settings.service_config.context_window
        if override is not None and override.context_window is not None:
            context_window = override.context_window
        models.append(
            EffectiveModel(
                id=model_id,
                input_modalities=modalities,
                context_window=context_window,
                source="gateway" if model_id in gateway_ids else "admin",
                overridden=override is not None and model_id in gateway_ids,
            )
        )
    return EffectiveModelCatalog(tuple(models), incomplete=incomplete, stale=stale)


def resolve_platform_default(
    settings: RuntimeModelSettings,
    catalog: EffectiveModelCatalog,
) -> tuple[str, str]:
    ids = set(catalog.ids)
    admin_default = (settings.admin_default_model_id or "").strip()
    if admin_default in ids:
        return admin_default, "admin"
    startup_default = settings.service_config.model.strip()
    if startup_default.lower() != "auto" and startup_default in ids:
        return startup_default, "startup"
    if catalog.models:
        return catalog.models[0].id, "gateway"
    return "", "none"


def resolve_new_session_model(
    settings: RuntimeModelSettings,
    catalog: EffectiveModelCatalog,
    *,
    user_id: str,
    preferences: UserPreferenceStore,
) -> str | None:
    preferred = preferences.get_preference(user_id, "preferred_model")
    if preferred and catalog.get(preferred) is not None:
        return preferred
    if preferred and not catalog.incomplete:
        preferences.delete_preference(user_id, "preferred_model")
    resolved, _ = resolve_platform_default(settings, catalog)
    return resolved or None
