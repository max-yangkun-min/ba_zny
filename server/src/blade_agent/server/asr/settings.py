"""管理员可运行时修改的 ASR 密钥。"""

from __future__ import annotations

import os
from dataclasses import dataclass

from blade_agent.server.auth import PLATFORM_USER_ID, UserDB

ASR_SETTINGS_KEY = "asr.api_key"


@dataclass(frozen=True)
class AsrSettings:
    api_key: str = ""

    @property
    def enabled(self) -> bool:
        return bool(self.api_key)


class AsrSettingsStore:
    """持久化平台 ASR 密钥；未保存过时兼容启动环境变量。"""

    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db

    def load_saved(self) -> AsrSettings | None:
        raw = self._user_db.get_preference(PLATFORM_USER_ID, ASR_SETTINGS_KEY)
        if raw is None:
            return None
        return AsrSettings(api_key=raw.strip())

    def load(self) -> AsrSettings:
        saved = self.load_saved()
        if saved is not None:
            return saved
        return AsrSettings(api_key=os.environ.get("ASR_API_KEY", "").strip())

    def save(self, settings: AsrSettings) -> None:
        self._user_db.set_preference(
            PLATFORM_USER_ID,
            ASR_SETTINGS_KEY,
            settings.api_key,
        )

    def update(self, api_key: str | None) -> AsrSettings:
        current = self.load()
        settings = AsrSettings(
            api_key=current.api_key if api_key is None else api_key.strip()
        )
        self.save(settings)
        return settings
