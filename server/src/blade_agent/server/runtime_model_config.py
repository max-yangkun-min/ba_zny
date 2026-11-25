"""Persistent platform model configurations used by the running Engine."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field, replace
from typing import Any, Literal

from blade_agent.host.llm.config import EngineConfig, ToolResultImageMode

from .auth import PLATFORM_USER_ID, UserDB

logger = logging.getLogger(__name__)

RUNTIME_MODEL_CONFIG_KEY = "llm.runtime_config"
MODEL_SERVICE_FIELDS = (
    "base_url",
    "api_key",
    "thinking_request_format",
    "model_auth_mode",
)
MODEL_DETAILS_FIELDS = (
    "model",
    "model_config_id",
    "context_window",
    "supports_vision",
    "vision_baseline",
)
MODEL_PROVIDER_FIELDS = ("provider_headers",)
ENGINE_MODEL_FIELDS = ("enable_thinking",)
MODEL_REQUEST_FIELDS = (
    "dialect",
    "reasoning_level",
    "reasoning_effort_map",
    "thinking_off_mode",
    "supports_developer_role",
    "supports_reasoning_effort",
    "supports_stream_usage",
    "max_tokens",
    "max_tokens_field",
    "temperature",
    "top_p",
    "send_tool_choice",
    "tool_choice",
    "extra_body",
)
RUNTIME_MODEL_FIELDS = (
    *MODEL_SERVICE_FIELDS,
    *MODEL_DETAILS_FIELDS,
    *MODEL_PROVIDER_FIELDS,
    *ENGINE_MODEL_FIELDS,
    *MODEL_REQUEST_FIELDS,
)
ModelAuthMode = Literal["current_user", "fixed_key", "none"]
ChatAvailability = Literal["unknown", "available", "unsupported", "unhealthy"]
DisabledBy = Literal["admin", "system"]
DEFAULT_PROVIDER_ID = "default"


def personal_service_baseline() -> EngineConfig:
    """The fallback a user's own provider is decoded against.

    User providers persist only their connection fields, so every other field is
    read from this fallback. ``EngineConfig()`` picks up the platform's
    ``SUPPORTS_VISION`` / ``TOOL_RESULT_IMAGE_MODE`` environment, which describe
    the platform's own default model and used to make every personal model
    text-only whenever the platform default could not read images. A user's
    service has its own capability, so image policy starts neutral here and is
    decided by the user's model settings, the provider catalogue, or the runtime
    rejection mark.
    """
    base = EngineConfig(base_url="", api_key="", model="")
    return base.model_copy(
        update={
            "supports_vision": True,
            "tool_result_image_mode": ToolResultImageMode.USER_MESSAGE,
        }
    )


def merge_model_config(base: EngineConfig, values: dict[str, Any]) -> EngineConfig:
    data = base.model_dump()
    data.update({key: values[key] for key in RUNTIME_MODEL_FIELDS if key in values})
    return EngineConfig.model_validate(data)


@dataclass(frozen=True, slots=True)
class RuntimeModelOverride:
    model_id: str
    context_window: int | None = None
    supports_text: bool | None = None
    supports_vision: bool | None = None
    supports_reasoning: bool | None = None
    reasoning_capability_probed: bool = False
    custom: bool = False
    # 以下为模型级请求参数；None 表示沿用服务默认。
    dialect: str | None = None
    reasoning_level: str | None = None
    reasoning_effort_map: dict[str, str | None] | None = None
    thinking_off_mode: str | None = None
    supports_developer_role: bool | None = None
    supports_reasoning_effort: bool | None = None
    supports_stream_usage: bool | None = None
    max_tokens: int | None = None
    max_tokens_field: str | None = None
    temperature: float | None = None
    top_p: float | None = None
    send_tool_choice: bool | None = None
    tool_choice: str | None = None
    extra_body: dict[str, Any] | None = None
    probed_at: str | None = None
    probe_summary: str | None = None
    config_id: str = ""
    provider_id: str = DEFAULT_PROVIDER_ID
    display_name: str = ""
    enabled: bool = True
    chat_availability: ChatAvailability = "available"
    chat_availability_reason: str = ""
    disabled_by: DisabledBy | None = None
    disabled_reason: str = ""
    disabled_at: str | None = None
    consecutive_chat_failures: int = 0
    last_probe_at: str | None = None

    def __post_init__(self) -> None:
        if not self.model_id.strip():
            raise ValueError("模型名称不能为空")
        if self.context_window is not None and self.context_window <= 0:
            raise ValueError("模型上下文上限必须大于零")

    def request_params(self) -> dict[str, Any]:
        """Only the fields this model actually overrides."""
        values = {
            field_name: getattr(self, field_name) for field_name in MODEL_REQUEST_FIELDS
        }
        return {key: value for key, value in values.items() if value is not None}

    @property
    def route_id(self) -> str:
        return self.config_id or make_model_config_id(self.provider_id, self.model_id)


@dataclass(frozen=True, slots=True)
class RuntimeProviderSpec:
    id: str
    name: str
    service_config: EngineConfig
    auth_mode: ModelAuthMode
    headers: dict[str, str] = field(default_factory=dict)
    enabled: bool = True
    last_synced_at: str | None = None
    last_sync_error: str | None = None
    encrypted_api_key: str = ""
    proxy_url: str = ""
    verify_ssl: bool = True

    def __post_init__(self) -> None:
        if not self.id.strip():
            raise ValueError("Provider ID 不能为空")
        if not self.name.strip():
            raise ValueError("Provider 名称不能为空")


@dataclass(frozen=True, slots=True)
class RuntimeModelSettings:
    service_config: EngineConfig
    auth_mode: ModelAuthMode
    service_overridden: bool = False
    admin_default_model_id: str | None = None
    model_overrides: tuple[RuntimeModelOverride, ...] = ()
    active_provider_id: str = DEFAULT_PROVIDER_ID
    providers: tuple[RuntimeProviderSpec, ...] = ()
    # The platform always has a service, so an empty provider list is filled from
    # the startup configuration. A user has no such fallback: having added none
    # means owning none, and borrowing the platform's service would present it as
    # theirs.
    allow_no_providers: bool = False

    def __post_init__(self) -> None:
        providers = self.providers
        if not providers and not self.allow_no_providers:
            providers = (
                RuntimeProviderSpec(
                    id=self.active_provider_id,
                    name=_provider_name(self.service_config, self.active_provider_id),
                    service_config=self.service_config,
                    auth_mode=self.auth_mode,
                ),
            )
            object.__setattr__(self, "providers", providers)
        if not providers:
            object.__setattr__(self, "active_provider_id", "")
            return
        provider_ids = [item.id for item in providers]
        if len(provider_ids) != len(set(provider_ids)):
            raise ValueError("每个 Provider ID 只能保存一条配置")
        if self.active_provider_id not in set(provider_ids):
            raise ValueError("当前 Provider 不存在")

        active = next(item for item in providers if item.id == self.active_provider_id)
        if (
            active.service_config != self.service_config
            or active.auth_mode != self.auth_mode
        ):
            providers = tuple(
                replace(
                    item,
                    service_config=self.service_config,
                    auth_mode=self.auth_mode,
                )
                if item.id == self.active_provider_id
                else item
                for item in providers
            )
            object.__setattr__(self, "providers", providers)

        route_ids = [item.route_id for item in self.model_overrides]
        if len(route_ids) != len(set(route_ids)):
            raise ValueError("每个模型路由只能保存一条配置")
        unknown = {item.provider_id for item in self.model_overrides} - set(
            provider_ids
        )
        if unknown:
            raise ValueError("模型引用了不存在的 Provider")

    def get_override(
        self,
        model_id: str,
        provider_id: str | None = None,
    ) -> RuntimeModelOverride | None:
        if provider_id is not None:
            return next(
                (
                    item
                    for item in self.model_overrides
                    if item.provider_id == provider_id
                    and (item.route_id == model_id or item.model_id == model_id)
                ),
                None,
            )
        return next(
            (item for item in self.model_overrides if item.route_id == model_id),
            None,
        )

    def get_provider(
        self, provider_id: str | None = None
    ) -> RuntimeProviderSpec | None:
        wanted = provider_id or self.active_provider_id
        return next((item for item in self.providers if item.id == wanted), None)


def make_model_config_id(provider_id: str, model_id: str) -> str:
    if provider_id == DEFAULT_PROVIDER_ID:
        return model_id
    return f"{provider_id}::{model_id}"


def _provider_name(config: EngineConfig, provider_id: str) -> str:
    from urllib.parse import urlsplit

    hostname = urlsplit(config.base_url).hostname
    return hostname or provider_id


def startup_model_auth_mode(api_key: str) -> ModelAuthMode:
    """Resolve the startup connection mode before an administrator saves one."""
    key = api_key.strip()
    if not key or key.startswith("sk-blade-"):
        return "current_user"
    return "fixed_key"


class RuntimeModelSettingsStore:
    """Persist sparse model-service settings per owner.

    Administrators read and write the platform-wide configuration stored under
    ``PLATFORM_USER_ID``; a user's own providers live under that user's id. The
    payload shape is identical for both, so a field added for the administrator
    is immediately available to user-level configuration.

    Routes receive an owner-bound instance (see ``bound_to``), so handlers never
    pass an owner and cannot widen access by mistake.
    """

    def __init__(self, user_db: UserDB, owner: str = PLATFORM_USER_ID) -> None:
        self._user_db = user_db
        self._owner = owner

    @property
    def owner(self) -> str:
        return self._owner

    def bound_to(self, owner: str) -> "RuntimeModelSettingsStore":
        """A view over the same database scoped to one owner."""
        return RuntimeModelSettingsStore(self._user_db, owner)

    def has_saved_config(self, *, owner: str | None = None) -> bool:
        return self._read_raw(owner=owner) is not None

    def load_settings(
        self, fallback: EngineConfig, *, owner: str | None = None
    ) -> RuntimeModelSettings:
        raw = self._read_raw(owner=owner)
        if raw is None:
            return _startup_settings(fallback)
        try:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("saved model settings must be an object")
            if parsed.get("schema_version") == 2:
                return _settings_from_v2_payload(parsed, fallback)
            return _settings_from_legacy_payload(parsed, fallback)
        except (KeyError, TypeError, ValueError, json.JSONDecodeError):
            logger.warning(
                "saved runtime model settings are invalid; using startup config"
            )
            return _startup_settings(fallback)

    def save_settings(
        self, settings: RuntimeModelSettings, *, owner: str | None = None
    ) -> None:
        payload: dict[str, Any] = {
            "schema_version": 2,
            "active_provider_id": settings.active_provider_id,
            "service_overridden": settings.service_overridden,
            "providers": {
                provider.id: {
                    "name": provider.name,
                    "service_override": {
                        key: getattr(provider.service_config, key)
                        for key in MODEL_SERVICE_FIELDS
                    },
                    "auth_mode": provider.auth_mode,
                    "headers": provider.headers,
                    "enabled": provider.enabled,
                    "last_synced_at": provider.last_synced_at,
                    "last_sync_error": provider.last_sync_error,
                    "encrypted_api_key": provider.encrypted_api_key,
                    "proxy_url": provider.proxy_url,
                    "verify_ssl": provider.verify_ssl,
                }
                for provider in settings.providers
            },
            "admin_default_model_id": settings.admin_default_model_id,
            "model_overrides": {
                item.route_id: {
                    "config_id": item.route_id,
                    "provider_id": item.provider_id,
                    "model_id": item.model_id,
                    "display_name": item.display_name,
                    "enabled": item.enabled,
                    "chat_availability": item.chat_availability,
                    "chat_availability_reason": item.chat_availability_reason,
                    "disabled_by": item.disabled_by,
                    "disabled_reason": item.disabled_reason,
                    "disabled_at": item.disabled_at,
                    "consecutive_chat_failures": item.consecutive_chat_failures,
                    "last_probe_at": item.last_probe_at,
                    "context_window": item.context_window,
                    "supports_text": item.supports_text,
                    "supports_vision": item.supports_vision,
                    "supports_reasoning": item.supports_reasoning,
                    "reasoning_capability_probed": item.reasoning_capability_probed,
                    "custom": item.custom,
                    "probed_at": item.probed_at,
                    "probe_summary": item.probe_summary,
                    **{
                        field_name: getattr(item, field_name)
                        for field_name in MODEL_REQUEST_FIELDS
                    },
                }
                for item in settings.model_overrides
            },
        }
        self._user_db.set_preference(
            owner or self._owner,
            RUNTIME_MODEL_CONFIG_KEY,
            json.dumps(payload, ensure_ascii=False),
        )

    def clear(self) -> None:
        """Forget this owner's configuration entirely.

        A user removing their last provider has no models of their own; there is
        no meaningful "empty provider list" to store, because the collection
        always carries at least one. Deleting the record is that state.
        """
        self._user_db.delete_preference(self._owner, RUNTIME_MODEL_CONFIG_KEY)

    def _read_raw(self, *, owner: str | None = None) -> str | None:
        return self._user_db.get_preference(
            owner or self._owner, RUNTIME_MODEL_CONFIG_KEY
        )


def _settings_from_v2_payload(
    parsed: dict[str, Any], fallback: EngineConfig
) -> RuntimeModelSettings:
    raw_providers = parsed.get("providers")
    if not isinstance(raw_providers, dict) or not raw_providers:
        raise ValueError("providers must be a non-empty object")
    providers = tuple(
        _provider_from_payload(str(provider_id), value, fallback)
        for provider_id, value in raw_providers.items()
        if isinstance(value, dict) and str(provider_id).strip()
    )
    if len(providers) != len(raw_providers):
        raise ValueError("provider payload is invalid")
    active_provider_id = _optional_str(parsed.get("active_provider_id"))
    if active_provider_id is None:
        raise ValueError("active_provider_id is required")
    active = next(
        (item for item in providers if item.id == active_provider_id),
        None,
    )
    if active is None:
        raise ValueError("active provider does not exist")
    raw_overrides = parsed.get("model_overrides")
    if not isinstance(raw_overrides, dict):
        raise ValueError("model_overrides must be an object")
    overrides = tuple(
        _override_from_payload(str(route_id), value)
        for route_id, value in raw_overrides.items()
        if isinstance(value, dict) and str(route_id).strip()
    )
    if len(overrides) != len(raw_overrides):
        raise ValueError("model override payload is invalid")
    default = _optional_str(parsed.get("admin_default_model_id"))
    return RuntimeModelSettings(
        service_config=active.service_config,
        auth_mode=active.auth_mode,
        service_overridden=bool(parsed.get("service_overridden", True)),
        admin_default_model_id=default,
        model_overrides=overrides,
        active_provider_id=active_provider_id,
        providers=providers,
    )


def _settings_from_legacy_payload(
    parsed: dict[str, Any], fallback: EngineConfig
) -> RuntimeModelSettings:
    service_values = parsed.get("service_override")
    if service_values is not None and not isinstance(service_values, dict):
        raise ValueError("service_override must be an object or null")
    raw_mode = parsed.get("auth_mode")
    if raw_mode not in {"current_user", "fixed_key", "none"}:
        raise ValueError("auth_mode is invalid")
    auth_mode: ModelAuthMode = raw_mode
    service = merge_model_config(fallback, service_values or {})
    service = merge_model_config(
        service,
        {
            "api_key": "" if auth_mode != "fixed_key" else service.api_key,
            "model_auth_mode": auth_mode,
        },
    )
    raw_overrides = parsed.get("model_overrides")
    if not isinstance(raw_overrides, dict):
        raise ValueError("model_overrides must be an object")
    overrides = tuple(
        _override_from_payload(str(model_id), value)
        for model_id, value in raw_overrides.items()
        if isinstance(value, dict) and str(model_id).strip()
    )
    default = parsed.get("admin_default_model_id")
    return RuntimeModelSettings(
        service_config=service,
        auth_mode=auth_mode,
        service_overridden=service_values is not None,
        admin_default_model_id=(
            str(default).strip()
            if isinstance(default, str) and default.strip()
            else None
        ),
        model_overrides=overrides,
    )


def _provider_from_payload(
    provider_id: str,
    value: dict[str, Any],
    fallback: EngineConfig,
) -> RuntimeProviderSpec:
    service_values = value.get("service_override")
    if not isinstance(service_values, dict):
        raise ValueError("provider service_override must be an object")
    raw_mode = value.get("auth_mode")
    if raw_mode not in {"current_user", "fixed_key", "none"}:
        raise ValueError("provider auth_mode is invalid")
    auth_mode: ModelAuthMode = raw_mode
    service = merge_model_config(fallback, service_values)
    service = merge_model_config(
        service,
        {
            "api_key": "" if auth_mode != "fixed_key" else service.api_key,
            "model_auth_mode": auth_mode,
        },
    )
    raw_headers = value.get("headers", {})
    if not isinstance(raw_headers, dict) or not all(
        isinstance(key, str) and isinstance(item, str)
        for key, item in raw_headers.items()
    ):
        raise ValueError("provider headers must contain strings")
    return RuntimeProviderSpec(
        id=provider_id,
        name=_optional_str(value.get("name")) or _provider_name(service, provider_id),
        service_config=service,
        auth_mode=auth_mode,
        headers=dict(raw_headers),
        enabled=bool(value.get("enabled", True)),
        last_synced_at=_optional_str(value.get("last_synced_at")),
        last_sync_error=_optional_str(value.get("last_sync_error")),
        encrypted_api_key=_optional_str(value.get("encrypted_api_key")) or "",
        proxy_url=_optional_str(value.get("proxy_url")) or "",
        verify_ssl=value.get("verify_ssl") is not False,
    )


def _override_from_payload(
    route_id: str, value: dict[str, Any]
) -> RuntimeModelOverride:
    extra_body = value.get("extra_body")
    model_id = _optional_str(value.get("model_id")) or route_id
    return RuntimeModelOverride(
        model_id=model_id,
        config_id=_optional_str(value.get("config_id")) or route_id,
        provider_id=_optional_str(value.get("provider_id")) or DEFAULT_PROVIDER_ID,
        display_name=_optional_str(value.get("display_name")) or "",
        enabled=bool(value.get("enabled", True)),
        chat_availability=_chat_availability(value.get("chat_availability")),
        chat_availability_reason=(
            _optional_str(value.get("chat_availability_reason")) or ""
        ),
        disabled_by=_disabled_by(value.get("disabled_by")),
        disabled_reason=_optional_str(value.get("disabled_reason")) or "",
        disabled_at=_optional_str(value.get("disabled_at")),
        consecutive_chat_failures=max(
            0, int(value.get("consecutive_chat_failures") or 0)
        ),
        last_probe_at=_optional_str(value.get("last_probe_at")),
        context_window=(
            int(value["context_window"])
            if value.get("context_window") is not None
            else None
        ),
        supports_text=(
            bool(value["supports_text"])
            if value.get("supports_text") is not None
            else None
        ),
        supports_vision=(
            bool(value["supports_vision"])
            if value.get("supports_vision") is not None
            else None
        ),
        supports_reasoning=(
            bool(value["supports_reasoning"])
            if value.get("supports_reasoning") is not None
            else None
        ),
        reasoning_capability_probed=bool(
            value.get("reasoning_capability_probed", False)
        ),
        custom=bool(value.get("custom", False)),
        dialect=_optional_str(value.get("dialect")),
        reasoning_level=_optional_str(value.get("reasoning_level")),
        reasoning_effort_map=_optional_reasoning_map(value.get("reasoning_effort_map")),
        thinking_off_mode=_optional_str(value.get("thinking_off_mode")),
        supports_developer_role=(
            bool(value["supports_developer_role"])
            if value.get("supports_developer_role") is not None
            else None
        ),
        supports_reasoning_effort=(
            bool(value["supports_reasoning_effort"])
            if value.get("supports_reasoning_effort") is not None
            else None
        ),
        supports_stream_usage=(
            bool(value["supports_stream_usage"])
            if value.get("supports_stream_usage") is not None
            else None
        ),
        max_tokens=(
            int(value["max_tokens"]) if value.get("max_tokens") is not None else None
        ),
        max_tokens_field=_optional_str(value.get("max_tokens_field")),
        temperature=(
            float(value["temperature"])
            if value.get("temperature") is not None
            else None
        ),
        top_p=float(value["top_p"]) if value.get("top_p") is not None else None,
        send_tool_choice=(
            bool(value["send_tool_choice"])
            if value.get("send_tool_choice") is not None
            else None
        ),
        tool_choice=_optional_str(value.get("tool_choice")),
        extra_body=dict(extra_body) if isinstance(extra_body, dict) else None,
        probed_at=_optional_str(value.get("probed_at")),
        probe_summary=_optional_str(value.get("probe_summary")),
    )


def _optional_str(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    return stripped or None


def _optional_reasoning_map(value: Any) -> dict[str, str | None] | None:
    if not isinstance(value, dict):
        return None
    return {
        str(key): item.strip() if isinstance(item, str) and item.strip() else None
        for key, item in value.items()
    }


def _chat_availability(value: Any) -> ChatAvailability:
    if value in {"unknown", "available", "unsupported", "unhealthy"}:
        return value
    return "available"


def _disabled_by(value: Any) -> DisabledBy | None:
    return value if value in {"admin", "system"} else None


def _startup_settings(fallback: EngineConfig) -> RuntimeModelSettings:
    auth_mode = startup_model_auth_mode(fallback.api_key)
    return RuntimeModelSettings(
        service_config=merge_model_config(
            fallback,
            {
                "api_key": "" if auth_mode == "current_user" else fallback.api_key,
                "model_auth_mode": auth_mode,
            },
        ),
        auth_mode=auth_mode,
    )
