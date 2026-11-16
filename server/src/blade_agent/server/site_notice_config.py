"""管理员可热更新的全站通知条。

首页顶部的通知条由管理员在运营中心配置，所有用户共享同一份内容。配置落在
平台偏好里，和 sentry/nav 同一套机制。

用户自己选的"不再显示"不进这里：那是每个用户自己的偏好（见
routes/user_preferences 的 ``ui.site_notice_dismissed``），管理员改通知内容时
按通知标识重置。

未配置、已关闭或数据损坏时一律按"不展示"处理：默认不往所有用户的首页顶上加
一条横条。
"""

from __future__ import annotations

import json
import logging
import uuid
from dataclasses import dataclass

from .auth import PLATFORM_USER_ID, UserDB

logger = logging.getLogger(__name__)

SITE_NOTICE_CONFIG_KEY = "site_notice.runtime_config"
MAX_NOTICE_TITLE = 60
MAX_NOTICE_BODY = 500


@dataclass(frozen=True)
class SiteNoticeSettings:
    #: 管理员是否打开这条通知。false 时前端不展示，内容保留。
    enabled: bool = False
    title: str = ""
    body: str = ""
    #: 每次保存内容时重新生成；用户"不再显示"记录的是这个值，
    #: 所以改了内容就会对所有人重新出现一次。
    notice_id: str = ""


class SiteNoticeSettingsStore:
    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db

    def load(self) -> SiteNoticeSettings:
        raw = self._user_db.get_preference(PLATFORM_USER_ID, SITE_NOTICE_CONFIG_KEY)
        if raw is None:
            return SiteNoticeSettings()
        try:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("saved site notice settings must be an object")
        except (ValueError, json.JSONDecodeError):
            logger.warning("saved site notice settings are invalid; treating as unset")
            return SiteNoticeSettings()
        return SiteNoticeSettings(
            enabled=parsed.get("enabled") is True,
            title=_clip(parsed.get("title"), MAX_NOTICE_TITLE),
            body=_clip(parsed.get("body"), MAX_NOTICE_BODY),
            notice_id=_clip(parsed.get("notice_id"), 64),
        )

    def save(self, settings: SiteNoticeSettings) -> SiteNoticeSettings:
        """写入通知，并给这次内容分配一个新的通知标识。

        每次保存都换标识，是为了让"改了内容就是一条新通知"只有一个判定点：
        用户存的旧标识必然对不上，不依赖调用方是否记得清空。内容为空时没有
        可展示的东西，直接按关闭处理。
        """
        title = _clip(settings.title, MAX_NOTICE_TITLE)
        body = _clip(settings.body, MAX_NOTICE_BODY)
        has_content = bool(title or body)
        stored = SiteNoticeSettings(
            enabled=settings.enabled and has_content,
            title=title,
            body=body,
            notice_id=uuid.uuid4().hex if has_content else "",
        )
        payload = {
            "schema_version": 1,
            "enabled": stored.enabled,
            "title": stored.title,
            "body": stored.body,
            "notice_id": stored.notice_id,
        }
        self._user_db.set_preference(
            PLATFORM_USER_ID,
            SITE_NOTICE_CONFIG_KEY,
            json.dumps(payload, ensure_ascii=False),
        )
        return stored


def _clip(value: object, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()[:limit]
