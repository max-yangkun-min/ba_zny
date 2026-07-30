"""Persistent platform model configurations used by the running Engine."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from typing import Any, Literal

from blade_agent.host.llm.config import EngineConfig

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
    "context_window",
    "supports_vision",
    "vision_baseline",
)
RUNTIME_MODEL_FIELDS = (*MODEL_SERVICE_FIELDS, *MODEL_DETAILS_FIELDS)
ModelAuthMode = Literal["current_user", "fixed_key", "none"]


def merge_model_config(base: EngineConfig, values: dict[str, Any]) -> EngineConfig:
    data = base.model_dump()
    data.update({key: values[key] for key in RUNTIME_MODEL_FIELDS if key in values})
    return EngineConfig.model_validate(data)


@dataclass(frozen=True, slots=True)
class RuntimeModelOverride:
    model_id: str
    context_window: int | None = None
    supports_vision: bool | None = None
    custom: bool = False

    def __post_init__(self) -> None:
        if not self.model_id.strip():
            raise ValueError("模型名称不能为空")
        if self.context_window is not None and self.context_window <= 0:
            raise ValueError("模型上下文上限必须大于零")


@dataclass(frozen=True, slots=True)
class RuntimeModelSettings:
    service_config: EngineConfig
    auth_mode: ModelAuthMode
    service_overridden: bool = False
    admin_default_model_id: str | None = None
    model_overrides: tuple[RuntimeModelOverride, ...] = ()

    def __post_init__(self) -> None:
        ids = [item.model_id for item in self.model_overrides]
        if len(ids) != len(set(ids)):
            raise ValueError("每个模型只能保存一条覆盖")

    def get_override(self, model_id: str) -> RuntimeModelOverride | None:
        return next(
            (item for item in self.model_overrides if item.model_id == model_id),
            None,
        )


def startup_model_auth_mode(api_key: str) -> ModelAuthMode:
    """Resolve the startup connection mode before an administrator saves one."""
    key = api_key.strip()
    if not key or key.startswith("sk-blade-"):
        return "current_user"
    return "fixed_key"


class RuntimeModelSettingsStore:
    """Persist the administrator's sparse model-service settings."""

    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db

    def has_saved_config(self) -> bool:
        return self._read_raw() is not None

    def load_settings(self, fallback: EngineConfig) -> RuntimeModelSettings:
        raw = self._read_raw()
        if raw is None:
            return _startup_settings(fallback)
        try:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("saved model settings must be an object")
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
                RuntimeModelOverride(
                    model_id=str(model_id),
                    context_window=(
                        int(value["context_window"])
                        if value.get("context_window") is not None
                        else None
                    ),
                    supports_vision=(
                        bool(value["supports_vision"])
                        if value.get("supports_vision") is not None
                        else None
                    ),
                    custom=bool(value.get("custom", False)),
                )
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
        except (KeyError, TypeError, ValueError, json.JSONDecodeError):
            logger.warning(
                "saved runtime model settings are invalid; using startup config"
            )
            return _startup_settings(fallback)

    def save_settings(self, settings: RuntimeModelSettings) -> None:
        payload: dict[str, Any] = {
            "service_override": (
                {
                    key: getattr(settings.service_config, key)
                    for key in MODEL_SERVICE_FIELDS
                }
                if settings.service_overridden
                else None
            ),
            "auth_mode": settings.auth_mode,
            "admin_default_model_id": settings.admin_default_model_id,
            "model_overrides": {
                item.model_id: {
                    "context_window": item.context_window,
                    "supports_vision": item.supports_vision,
                    "custom": item.custom,
                }
                for item in settings.model_overrides
            },
        }
        self._user_db.set_preference(
            PLATFORM_USER_ID,
            RUNTIME_MODEL_CONFIG_KEY,
            json.dumps(payload, ensure_ascii=False),
        )

    def _read_raw(self) -> str | None:
        return self._user_db.get_preference(PLATFORM_USER_ID, RUNTIME_MODEL_CONFIG_KEY)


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
