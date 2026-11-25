"""Effective model catalog shared by public, admin and session creation paths."""

from __future__ import annotations

import hashlib
import json
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Protocol

from blade_agent.host.llm.model_capabilities import (
    ExtractedModels,
    fetch_model_capabilities,
)

from .runtime_model_config import (
    ChatAvailability,
    DEFAULT_PROVIDER_ID,
    RuntimeModelSettings,
    RuntimeProviderSpec,
    make_model_config_id,
)


def _owns_personal_model(user_id: str, model_id: str) -> bool:
    """Local import: ``personal_models`` imports deps, which imports this module."""
    from . import personal_models

    return personal_models.owns_model(user_id, model_id)


def is_batch_only_model_id(model_id: str) -> bool:
    """Return whether a provider model id denotes a Batch-only route."""
    return model_id.strip().lower().endswith(":batch")


class UserPreferenceStore(Protocol):
    def get_preference(self, user_id: str, key: str) -> str | None: ...

    def delete_preference(self, user_id: str, key: str) -> None: ...


@dataclass(frozen=True, slots=True)
class EffectiveModel:
    id: str
    model_id: str = ""
    display_name: str = ""
    provider_id: str = DEFAULT_PROVIDER_ID
    provider_name: str = ""
    input_modalities: tuple[str, ...] = ("text",)
    context_window: int = 0
    supports_reasoning: bool = False
    reasoning_capability_probed: bool = False
    reasoning_effort_map: dict[str, str | None] = field(default_factory=dict)
    source: str = "gateway"
    overridden: bool = False
    configured_enabled: bool = True
    enabled: bool = True
    chat_availability: ChatAvailability = "available"
    disabled_reason: str = ""
    backend: str = ""

    @property
    def supports_vision(self) -> bool:
        return "image" in self.input_modalities

    @property
    def supports_text(self) -> bool:
        return "text" in self.input_modalities

    @property
    def wire_model(self) -> str:
        return self.model_id or self.id

    @property
    def chat_available(self) -> bool:
        return (
            self.enabled
            and self.chat_availability not in {"unsupported", "unhealthy"}
            and self.supports_text
        )


@dataclass(frozen=True, slots=True)
class EffectiveModelCatalog:
    models: tuple[EffectiveModel, ...]
    incomplete: bool = False
    stale: bool = False
    unavailable_provider_ids: frozenset[str] = frozenset()
    provider_errors: dict[str, str] = field(default_factory=dict)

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
            reasoning_by_id={item.id: item.supports_reasoning for item in self.models},
            reasoning_effort_map_by_id={
                item.id: dict(item.reasoning_effort_map)
                for item in self.models
                if item.reasoning_effort_map
            },
        )


class ModelCatalogService:
    def __init__(self, *, refresh_seconds: float = 30.0) -> None:
        self._refresh_seconds = refresh_seconds
        self._lock = threading.RLock()
        self._snapshots: dict[str, tuple[ExtractedModels | None, float, bool, str]] = {}

    def get(
        self,
        settings: RuntimeModelSettings,
        *,
        force_refresh: bool = False,
        user_auth: tuple[str, dict[str, str]] | None = None,
        refresh_provider_ids: set[str] | None = None,
    ) -> EffectiveModelCatalog:
        """user_auth: 按用户令牌鉴权的 Provider 在刷新 /models 时使用的
        (api_key, 额外请求头)。不传则这类 Provider 以匿名方式请求。

        ``refresh_provider_ids`` 不传时保持常规目录刷新策略；传入集合时，
        只有集合内的 Provider 可以发起网络请求，其他 Provider 只读快照。
        """
        catalogs: list[EffectiveModelCatalog] = []
        provider_errors: dict[str, str] = {}
        now = time.monotonic()
        for provider in settings.providers:
            if not provider.enabled:
                continue
            config = provider.service_config
            if not config.base_url.strip() and not any(
                item.provider_id == provider.id for item in settings.model_overrides
            ):
                continue
            key = f"{provider.id}|{config.base_url.rstrip('/')}|" + hashlib.sha256(
                json.dumps([provider.auth_mode, config.api_key, provider.headers], sort_keys=True).encode()
            ).hexdigest()
            if provider.auth_mode == "current_user":
                fingerprint = (
                    hashlib.sha256(json.dumps(user_auth, sort_keys=True).encode()).hexdigest()
                    if user_auth
                    else "anonymous"
                )
                key = f"{key}|{fingerprint}"
            with self._lock:
                cached = self._snapshots.get(key)
            may_refresh = (
                not settings.allow_no_providers
                and (refresh_provider_ids is None or provider.id in refresh_provider_ids)
            )
            should_refresh = (
                may_refresh
                and bool(config.base_url.strip())
                and (
                    force_refresh
                    or cached is None
                    or now - cached[1] >= self._refresh_seconds
                )
            )
            fetched: ExtractedModels | None = None
            if should_refresh:
                api_key = ""
                auth_headers: dict[str, str] = {}
                if provider.auth_mode == "fixed_key":
                    api_key = config.api_key
                elif provider.auth_mode == "current_user" and user_auth is not None:
                    api_key, auth_headers = user_auth
                provider_headers = dict(provider.headers)
                if provider.auth_mode == "current_user":
                    provider_headers = {k: v for k, v in provider_headers.items() if k.lower() not in {"authorization", "x-user-id"}}
                errors: list[str] = []
                fetched = fetch_model_capabilities(
                    base_url=config.base_url,
                    api_key=api_key,
                    extra_headers={**provider_headers, **auth_headers},
                    force_refresh=True,
                    errors=errors,
                )
                if fetched is not None:
                    cached = (fetched, now, False, "")
                else:
                    previous = (
                        cached[0] if cached is not None and provider.auth_mode != "current_user" else None
                    )
                    cached = (previous, now, previous is not None, errors[0] if errors else "无法读取模型列表")
                with self._lock:
                    self._snapshots[key] = cached
            if cached is not None and cached[3]:
                provider_errors[provider.id] = cached[3]
            capabilities = fetched or (cached[0] if cached is not None else None)
            catalogs.append(
                _build_provider_catalog(
                    settings,
                    provider,
                    capabilities,
                    incomplete=capabilities is None,
                    stale=cached[2] if cached is not None else False,
                )
            )
        return EffectiveModelCatalog(
            tuple(model for catalog in catalogs for model in catalog.models),
            incomplete=any(catalog.incomplete for catalog in catalogs),
            stale=any(catalog.stale for catalog in catalogs),
            provider_errors=provider_errors,
            unavailable_provider_ids=frozenset(
                provider_id
                for catalog in catalogs
                for provider_id in catalog.unavailable_provider_ids
            ),
        )

    def invalidate(self, base_url: str | None = None) -> None:
        with self._lock:
            if base_url is None:
                self._snapshots.clear()
            else:
                for key in list(self._snapshots):
                    if key.split("|")[1] == base_url.rstrip("/"):
                        self._snapshots.pop(key, None)


def build_effective_catalog(
    settings: RuntimeModelSettings,
    capabilities: ExtractedModels | None,
    *,
    incomplete: bool = False,
    stale: bool = False,
) -> EffectiveModelCatalog:
    provider = settings.get_provider()
    if provider is None:
        return EffectiveModelCatalog((), incomplete=True)
    return _build_provider_catalog(
        settings,
        provider,
        capabilities,
        incomplete=incomplete,
        stale=stale,
    )


def _build_provider_catalog(
    settings: RuntimeModelSettings,
    provider: RuntimeProviderSpec,
    capabilities: ExtractedModels | None,
    *,
    incomplete: bool = False,
    stale: bool = False,
) -> EffectiveModelCatalog:
    gateway_ids = set(capabilities.ids if capabilities is not None else ())
    asr_ids = capabilities.asr_ids if capabilities is not None else set()
    overrides = {
        item.model_id: item
        for item in settings.model_overrides
        if item.provider_id == provider.id
    }
    candidate_ids = gateway_ids | {
        item.model_id
        for item in settings.model_overrides
        if item.provider_id == provider.id and item.custom and provider.auth_mode != "current_user"
    }
    if capabilities is None and provider.auth_mode != "current_user":
        candidate_ids.update(overrides)
        default_override = settings.get_override(settings.admin_default_model_id or "")
        if default_override is not None and default_override.provider_id == provider.id:
            candidate_ids.add(default_override.model_id)
        startup = provider.service_config.model.strip()
        if provider.id == settings.active_provider_id and startup.lower() != "auto":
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
        if override is not None and override.supports_text is False:
            modalities = tuple(item for item in modalities if item != "text")
        if override is not None and override.supports_vision is not None:
            current = set(modalities)
            if override.supports_vision:
                current.add("image")
            else:
                current.discard("image")
            modalities = tuple(item for item in ("text", "image") if item in current)
        context_window = (
            capabilities.context_window_by_id.get(model_id, 0)
            if capabilities is not None
            else 0
        )
        if provider.service_config.context_window > 0:
            context_window = provider.service_config.context_window
        if override is not None and override.context_window is not None:
            context_window = override.context_window
        upstream_reasoning = (
            capabilities.reasoning_by_id.get(model_id)
            if capabilities is not None
            else None
        )
        upstream_reasoning_map = (
            dict(capabilities.reasoning_effort_map_by_id.get(model_id, {}))
            if capabilities is not None
            else {}
        )
        probed_reasoning = (
            override.supports_reasoning
            if override is not None and override.reasoning_capability_probed
            else None
        )
        manually_mapped_reasoning = bool(
            override is not None
            and override.reasoning_effort_map is not None
            and any(
                value is not None for value in override.reasoning_effort_map.values()
            )
        )
        supports_reasoning = (
            True
            if manually_mapped_reasoning
            else probed_reasoning
            if probed_reasoning is not None
            else upstream_reasoning
            if upstream_reasoning is not None
            else False
        )
        reasoning_effort_map = (
            dict(override.reasoning_effort_map)
            if override is not None and override.reasoning_effort_map is not None
            else upstream_reasoning_map
        )
        batch_only = is_batch_only_model_id(model_id)
        configured_enabled = override.enabled if override is not None else True
        chat_availability: ChatAvailability = (
            override.chat_availability if override is not None else "available"
        )
        disabled_reason = override.disabled_reason if override is not None else ""
        if batch_only:
            chat_availability = "unsupported"
            disabled_reason = "该模型仅支持批处理"
        elif "text" not in modalities:
            chat_availability = "unsupported"
            disabled_reason = "未启用文本输入，不能用于对话"
        models.append(
            EffectiveModel(
                id=make_model_config_id(provider.id, model_id),
                model_id=model_id,
                display_name=override.display_name if override is not None else "",
                provider_id=provider.id,
                provider_name=provider.name,
                backend=capabilities.backend if capabilities is not None else "",
                input_modalities=modalities,
                context_window=context_window,
                supports_reasoning=supports_reasoning,
                reasoning_capability_probed=(
                    override.reasoning_capability_probed
                    if override is not None
                    else False
                ),
                reasoning_effort_map=reasoning_effort_map,
                source="gateway" if model_id in gateway_ids else "admin",
                overridden=override is not None and model_id in gateway_ids,
                configured_enabled=configured_enabled and not batch_only,
                enabled=(
                    configured_enabled
                    and not batch_only
                    and chat_availability != "unsupported"
                    and "text" in modalities
                ),
                chat_availability=chat_availability,
                disabled_reason=disabled_reason,
            )
        )
    return EffectiveModelCatalog(
        tuple(models),
        incomplete=incomplete,
        stale=stale,
        unavailable_provider_ids=(
            frozenset({provider.id}) if incomplete or stale else frozenset()
        ),
    )


def resolve_platform_default(
    settings: RuntimeModelSettings,
    catalog: EffectiveModelCatalog,
) -> tuple[str, str]:
    ids = {item.id for item in catalog.models if item.chat_available}
    admin_default = (settings.admin_default_model_id or "").strip()
    if admin_default in ids:
        return admin_default, "admin"
    startup_default = settings.service_config.model.strip()
    startup_route = make_model_config_id(settings.active_provider_id, startup_default)
    if startup_default.lower() != "auto" and startup_route in ids:
        return startup_route, "startup"
    if available := next(
        (item for item in catalog.models if item.chat_available), None
    ):
        return available.id, "gateway"
    return "", "none"


def resolve_new_session_model(
    settings: RuntimeModelSettings,
    catalog: EffectiveModelCatalog,
    *,
    user_id: str,
    preferences: UserPreferenceStore,
    personal_selection: Callable[[str, str], str] | None = None,
) -> str | None:
    preferred = preferences.get_preference(user_id, "preferred_model")
    if preferred and personal_selection is not None and _owns_personal_model(user_id, preferred):
        return personal_selection(user_id, preferred)
    preferred_item = catalog.get(preferred)
    if preferred and preferred_item is not None and preferred_item.chat_available:
        return preferred
    if preferred:
        if catalog.incomplete:
            raise ValueError("模型服务暂时不可用，请稍后重试或重新选择模型")
        raise ValueError(f"模型“{preferred}”当前不可用，请重新选择")
    resolved, _ = resolve_platform_default(settings, catalog)
    return resolved or None
