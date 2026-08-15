"""管理员可热更新的 Sentry 配置。

和联网检索一样：配置落在平台偏好里，保存后立刻重配进程内 SDK，不用重启。
从未保存过时回退环境变量，兼容已经用 SENTRY_DSN 部署的机器。
"""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Callable
from dataclasses import dataclass
from threading import Lock
from typing import Any

from .auth import PLATFORM_USER_ID, UserDB
from .sentry_filter import apply_sentry_settings, sentry_environment, validate_sentry_dsn

logger = logging.getLogger(__name__)

SENTRY_CONFIG_KEY = "sentry.runtime_config"


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


@dataclass(frozen=True)
class SentrySettings:
    dsn: str = ""
    environment: str = ""

    @property
    def enabled(self) -> bool:
        return bool(self.dsn)

    def resolved_environment(self) -> str:
        return sentry_environment(configured=self.environment)


class SentrySettingsStore:
    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db
        self._lock = Lock()

    def load_saved(self) -> SentrySettings | None:
        raw = self._user_db.get_preference(PLATFORM_USER_ID, SENTRY_CONFIG_KEY)
        if raw is None:
            return None
        try:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("saved sentry settings must be an object")
        except (ValueError, json.JSONDecodeError):
            logger.warning("saved sentry settings are invalid; treating as unset")
            return None
        return SentrySettings(
            dsn=_text(parsed.get("dsn")),
            environment=_text(parsed.get("environment")),
        )

    def load(self) -> SentrySettings:
        saved = self.load_saved()
        if saved is not None:
            return saved
        return SentrySettings(
            dsn=_text(os.environ.get("SENTRY_DSN")),
            environment=_text(os.environ.get("SENTRY_ENVIRONMENT")),
        )

    def save(self, settings: SentrySettings) -> None:
        payload = {
            "schema_version": 1,
            "dsn": settings.dsn,
            "environment": settings.environment,
        }
        self._user_db.set_preference(
            PLATFORM_USER_ID,
            SENTRY_CONFIG_KEY,
            json.dumps(payload, ensure_ascii=False),
        )

    def apply(self, settings: SentrySettings, *, fail_open: bool = False) -> None:
        try:
            apply_sentry_settings(settings.dsn, settings.environment)
        except Exception:
            if not fail_open:
                raise
            logger.warning("sentry 配置无效，跳过本次装载", exc_info=True)

    def update(
        self,
        merge: Callable[[SentrySettings], SentrySettings],
        *,
        fail_open: bool = False,
    ) -> SentrySettings:
        with self._lock:
            settings = merge(self.load())
            validate_sentry_dsn(settings.dsn)
            self.save(settings)
            self.apply(settings, fail_open=fail_open)
            return settings
