"""Persist the administrator's sidebar navigation settings."""

from __future__ import annotations

import json
import logging
import re
from urllib.parse import urlsplit

from pydantic import BaseModel, Field, ValidationError, field_validator

from .auth import PLATFORM_USER_ID, UserDB

logger = logging.getLogger(__name__)

NAV_CONFIG_KEY = "nav.runtime_config"
# 服务端硬上限只做防滥用尺寸控制；产品层面的 32 个页签上限由管理面板执行。
# 故意留出余量：面板保存时总会带上全部内置页签，两端同值会让"满配的合法
# 配置 + 补齐内置行"刚好超限、永远保存不进去。
MAX_NAV_TABS = 64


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
    # 非空 = 管理员自定义的链接页签（前端注册表里没有的 id）。只允许
    # http/https——这个值会原样出现在所有用户的 <a href> 和 iframe src 里，
    # javascript: 等伪协议必须在存储前挡掉。可含 {HOST} 占位符，由前端
    # 替换成访问者的 hostname（与已发布应用的 url 同一约定）。
    url: str = Field(default="", max_length=2048)

    @field_validator("url")
    @classmethod
    def _url_scheme(cls, value: str) -> str:
        value = value.strip()
        if not value:
            return value
        if not re.match(r"^https?://", value, re.IGNORECASE):
            raise ValueError("链接页签的地址必须以 http:// 或 https:// 开头")
        if re.search(r"\s", value):
            raise ValueError("链接页签的地址不能包含空白字符")
        # 光看前缀不够：http://、https://?x 这类残缺地址会保存成功但渲染时
        # 静默失效。把 {HOST} 占位符换成合法主机名后完整解析一次。
        substituted = value.replace("{HOST}", "host.invalid")
        try:
            parts = urlsplit(substituted)
            host = parts.hostname
            if not host:
                raise ValueError
            _ = parts.port  # 非法端口在这里抛 ValueError
            # urlsplit 不校验主机名语法，浏览器的 new URL 会拒绝的两类这里补上，
            # 否则保存成功但前端 resolveLink 静默丢弃：主机段含 %；
            # 形如 IPv4 但八位组超 255。
            if "%" in (parts.netloc or ""):
                raise ValueError
            if re.fullmatch(r"\d{1,3}(\.\d{1,3}){3}", host) and any(
                int(octet) > 255 for octet in host.split(".")
            ):
                raise ValueError
        except ValueError:
            raise ValueError("链接页签的地址不完整或格式不正确") from None
        return value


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
