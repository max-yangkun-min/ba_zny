"""管理员可热更新的全站访问统计展示开关。

访问统计的记录（UV/PV 采集）由 Go 网关独立负责，始终开启；这里只控制
Chat 顶部那行统计条是否展示。配置落在平台偏好里，和 sentry/nav 同一套机制。

从未保存过、或数据损坏时一律按"不展示"处理：默认不占用 Chat 顶部空间，
想看的部署由管理员在运营中心打开。
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass

from .auth import PLATFORM_USER_ID, UserDB

logger = logging.getLogger(__name__)

SITE_VISITS_CONFIG_KEY = "site_visits.runtime_config"


@dataclass(frozen=True)
class SiteVisitsSettings:
    #: Chat 顶部统计条是否展示。记录不受它影响。
    visible: bool = False


class SiteVisitsSettingsStore:
    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db

    def load(self) -> SiteVisitsSettings:
        raw = self._user_db.get_preference(PLATFORM_USER_ID, SITE_VISITS_CONFIG_KEY)
        if raw is None:
            return SiteVisitsSettings()
        try:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("saved site visits settings must be an object")
        except (ValueError, json.JSONDecodeError):
            logger.warning("saved site visits settings are invalid; treating as hidden")
            return SiteVisitsSettings()
        return SiteVisitsSettings(visible=parsed.get("visible") is True)

    def save(self, settings: SiteVisitsSettings) -> None:
        payload = {
            "schema_version": 1,
            "visible": settings.visible,
        }
        self._user_db.set_preference(
            PLATFORM_USER_ID,
            SITE_VISITS_CONFIG_KEY,
            json.dumps(payload, ensure_ascii=False),
        )
