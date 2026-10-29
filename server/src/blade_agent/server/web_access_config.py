"""Persist the administrator's web access settings."""

from __future__ import annotations

import json
import logging
from typing import Any, cast

from blade_agent.host.tool_host import WebAccessConfig
from blade_agent.host.tool_host.web.config import WebProvider

from .auth import PLATFORM_USER_ID, UserDB

logger = logging.getLogger(__name__)

WEB_ACCESS_CONFIG_KEY = "web_access.runtime_config"


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


class WebAccessSettingsStore:
    """联网检索配置的读写。

    配置只存在这里，不再从环境变量读：断网部署改不了环境变量，
    但管理员能进设置页面改，改完立刻生效。
    """

    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db

    def load(self) -> WebAccessConfig:
        raw = self._user_db.get_preference(PLATFORM_USER_ID, WEB_ACCESS_CONFIG_KEY)
        if raw is None:
            return WebAccessConfig()
        try:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("saved web access settings must be an object")
        except (ValueError, json.JSONDecodeError):
            logger.warning("saved web access settings are invalid; treating as unset")
            return WebAccessConfig()

        provider = parsed.get("provider", "exa")
        if provider not in ("exa", "deepseek"):
            logger.warning("saved web access provider is invalid; treating as unset")
            return WebAccessConfig()
        config = WebAccessConfig(
            provider=cast(WebProvider, provider),
            api_key=_text(parsed.get("api_key")),
            base_url=_text(parsed.get("base_url")),
            proxy=_text(parsed.get("proxy")),
        )
        return config.normalized()

    def save(self, config: WebAccessConfig) -> None:
        normalized = config.normalized()
        payload = {
            "schema_version": 1,
            "provider": normalized.provider,
            "api_key": normalized.api_key,
            "base_url": normalized.base_url,
            "proxy": normalized.proxy,
        }
        self._user_db.set_preference(
            PLATFORM_USER_ID,
            WEB_ACCESS_CONFIG_KEY,
            json.dumps(payload, ensure_ascii=False),
        )
