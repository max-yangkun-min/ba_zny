"""Persist the administrator's sidebar navigation settings."""

from __future__ import annotations

import json
import logging

from pydantic import BaseModel, Field, ValidationError

from .auth import PLATFORM_USER_ID, UserDB

logger = logging.getLogger(__name__)

NAV_CONFIG_KEY = "nav.runtime_config"
MAX_NAV_TABS = 32


class NavTabSetting(BaseModel):
    """一个导航页签的管理员配置。

    页签的语义（路由、默认名称、默认图标、有哪些页签）由前端注册表定义，
    服务端只存差量：name/icon 为空串表示用前端默认值。前端会忽略它不认识
    的 id，所以这里不校验 id 是否存在。
    """

    id: str = Field(min_length=1, max_length=64)
    visible: bool = True
    name: str = Field(default="", max_length=32)
    icon: str = Field(default="", max_length=64)
    # "panel"（右侧切换）/"window"（新开浏览器标签）；空串 = 用前端默认。
    open_mode: str = Field(default="", max_length=16)


class NavSettingsStore:
    """导航页签配置的读写。未配置或数据损坏都回落为空列表（= 前端全用默认）。"""

    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db

    def load(self) -> list[NavTabSetting]:
        raw = self._user_db.get_preference(PLATFORM_USER_ID, NAV_CONFIG_KEY)
        if raw is None:
            return []
        try:
            parsed = json.loads(raw)
            tabs = parsed.get("tabs") if isinstance(parsed, dict) else None
            if not isinstance(tabs, list):
                raise ValueError("saved nav settings must contain a tabs list")
            return _dedupe([NavTabSetting.model_validate(item) for item in tabs])
        except (ValueError, ValidationError):
            logger.warning("saved nav settings are invalid; treating as unset")
            return []

    def save(self, tabs: list[NavTabSetting]) -> None:
        deduped = _dedupe(tabs)[:MAX_NAV_TABS]
        payload = {
            "schema_version": 1,
            "tabs": [tab.model_dump() for tab in deduped],
        }
        self._user_db.set_preference(
            PLATFORM_USER_ID,
            NAV_CONFIG_KEY,
            json.dumps(payload, ensure_ascii=False),
        )


def _dedupe(tabs: list[NavTabSetting]) -> list[NavTabSetting]:
    seen: set[str] = set()
    result: list[NavTabSetting] = []
    for tab in tabs:
        if tab.id in seen:
            continue
        seen.add(tab.id)
        result.append(tab)
    return result
