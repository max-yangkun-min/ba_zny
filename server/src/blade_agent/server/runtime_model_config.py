"""Persistent platform model configurations used by the running Engine."""

from __future__ import annotations

import json
import logging
from dataclasses import InitVar, dataclass
from typing import Any

from blade_agent.host.llm.config import EngineConfig

from .auth import PLATFORM_USER_ID, UserDB

logger = logging.getLogger(__name__)

RUNTIME_MODEL_CONFIG_KEY = "llm.runtime_config"
STARTUP_MODEL_CONFIG_ID = "startup-default"
RUNTIME_MODEL_FIELDS = (
    "model",
    "base_url",
    "api_key",
    "context_window",
    "supports_vision",
    "thinking_request_format",
)


def merge_model_config(base: EngineConfig, values: dict[str, Any]) -> EngineConfig:
    data = base.model_dump()
    data.update({key: values[key] for key in RUNTIME_MODEL_FIELDS if key in values})
    return EngineConfig.model_validate(data)


@dataclass(frozen=True, slots=True)
class RuntimeModelConfigEntry:
    id: str
    config: EngineConfig


@dataclass(frozen=True, slots=True)
class RuntimeModelConfigSet:
    entries: tuple[RuntimeModelConfigEntry, ...]
    default_config_id: str
    allow_empty_startup_model: InitVar[bool] = False

    def __post_init__(self, allow_empty_startup_model: bool) -> None:
        if not self.entries:
            raise ValueError("至少需要一个模型配置")
        ids = [entry.id for entry in self.entries]
        if any(not config_id.strip() for config_id in ids) or len(ids) != len(set(ids)):
            raise ValueError("模型配置 ID 必须非空且唯一")
        models = [entry.config.model.strip() for entry in self.entries]
        empty_startup_fallback = (
            allow_empty_startup_model
            and len(self.entries) == 1
            and self.entries[0].id == STARTUP_MODEL_CONFIG_ID
        )
        if any(not model for model in models) and not empty_startup_fallback:
            raise ValueError("模型名称不能为空")
        if len(models) != len(set(models)):
            raise ValueError("每个模型只能保存一条配置")
        if self.default_config_id not in set(ids):
            raise ValueError("默认模型配置不存在")

    @property
    def default_entry(self) -> RuntimeModelConfigEntry:
        entry = self.get(self.default_config_id)
        if entry is None:  # protected by __post_init__
            raise ValueError("默认模型配置不存在")
        return entry

    def get(self, config_id: str) -> RuntimeModelConfigEntry | None:
        return next((entry for entry in self.entries if entry.id == config_id), None)

    def get_by_model(self, model: str) -> RuntimeModelConfigEntry | None:
        return next((entry for entry in self.entries if entry.config.model == model), None)


def single_model_config_set(config: EngineConfig) -> RuntimeModelConfigSet:
    return RuntimeModelConfigSet(
        entries=(RuntimeModelConfigEntry(STARTUP_MODEL_CONFIG_ID, config),),
        default_config_id=STARTUP_MODEL_CONFIG_ID,
        allow_empty_startup_model=True,
    )


class RuntimeModelConfigStore:
    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db

    def has_saved_config(self) -> bool:
        return self._read_raw() is not None

    def load(self, fallback: EngineConfig) -> RuntimeModelConfigSet:
        raw = self._read_raw()
        if raw is None:
            return single_model_config_set(fallback)
        try:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("saved model config must be an object")
            if isinstance(parsed.get("configs"), list):
                entries = tuple(
                    RuntimeModelConfigEntry(
                        id=str(item["id"]),
                        config=merge_model_config(fallback, item["config"]),
                    )
                    for item in parsed["configs"]
                    if isinstance(item, dict) and isinstance(item.get("config"), dict)
                )
                return RuntimeModelConfigSet(
                    entries=entries,
                    default_config_id=str(parsed.get("default_config_id") or ""),
                )

            # The feature was initially stored as one flat config. Load it as one
            # entry so a development database can be upgraded without data loss.
            config = merge_model_config(fallback, parsed)
            return RuntimeModelConfigSet(
                entries=(RuntimeModelConfigEntry(STARTUP_MODEL_CONFIG_ID, config),),
                default_config_id=STARTUP_MODEL_CONFIG_ID,
            )
        except (KeyError, TypeError, ValueError):
            logger.warning("saved runtime model config is invalid; using startup config")
            return single_model_config_set(fallback)

    def save(self, config_set: RuntimeModelConfigSet) -> None:
        payload = {
            "version": 2,
            "default_config_id": config_set.default_config_id,
            "configs": [
                {
                    "id": entry.id,
                    "config": {
                        key: getattr(entry.config, key) for key in RUNTIME_MODEL_FIELDS
                    },
                }
                for entry in config_set.entries
            ],
        }
        self._user_db.set_preference(
            PLATFORM_USER_ID,
            RUNTIME_MODEL_CONFIG_KEY,
            json.dumps(payload, ensure_ascii=False),
        )

    def _read_raw(self) -> str | None:
        return self._user_db.get_preference(PLATFORM_USER_ID, RUNTIME_MODEL_CONFIG_KEY)
