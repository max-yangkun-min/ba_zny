"""手机连接器 APK 的分发地址。

管理员可以在后台把它指到自己托管的静态文件（内网 CDN、S3、nginx 目录），
不配就用服务端自带的下载端点——本地开发和单机部署都不需要额外步骤。

**只存一个 URL，不存文件**：APK 五十多兆，进库进 git 都不合适；而且部署方
通常已经有自己的静态资源位置。
"""

from __future__ import annotations

import logging
from urllib.parse import urlsplit

from pydantic import BaseModel, Field, ValidationError, field_validator

from .auth import PLATFORM_USER_ID, UserDB

logger = logging.getLogger(__name__)

PHONE_CONNECTOR_CONFIG_KEY = "phone.connector_config"
#: 管理员没配时指向服务端自带的分发端点。
DEFAULT_CONNECTOR_URL = "/api/phone/connector.apk"


class PhoneConnectorConfig(BaseModel):
    """手机连接器的下载地址。

    ``url`` 允许相对路径（同源，默认值就是），也允许绝对 http(s) 地址。它会被
    放进二维码和一个 ``<a href>``，所有用户都能看到，所以 ``javascript:`` 这类
    伪协议必须在存储前挡掉。
    """

    url: str = Field(default=DEFAULT_CONNECTOR_URL, max_length=2048)

    @field_validator("url")
    @classmethod
    def _check_url(cls, value: str) -> str:
        text = value.strip()
        if not text:
            return DEFAULT_CONNECTOR_URL
        if text.startswith("/"):
            return text
        parsed = urlsplit(text)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("下载地址必须是 / 开头的相对路径，或 http(s) 绝对地址")
        return text


class PhoneConnectorSettingsStore:
    """复用 ``user_preferences``，挂在平台管理员用户名下。"""

    def __init__(self, db_path: object) -> None:
        self._user_db = UserDB(db_path)  # type: ignore[arg-type]

    def load(self) -> PhoneConnectorConfig:
        raw = self._user_db.get_preference(PLATFORM_USER_ID, PHONE_CONNECTOR_CONFIG_KEY)
        if not raw:
            return PhoneConnectorConfig()
        try:
            return PhoneConnectorConfig.model_validate_json(raw)
        except (ValidationError, ValueError):
            # 坏配置不能让设置页打不开：回退默认，并把问题留在日志里。
            logger.warning("phone connector config is invalid, falling back to default", exc_info=True)
            return PhoneConnectorConfig()

    def save(self, config: PhoneConnectorConfig) -> PhoneConnectorConfig:
        self._user_db.set_preference(
            PLATFORM_USER_ID, PHONE_CONNECTOR_CONFIG_KEY, config.model_dump_json()
        )
        return self.load()
