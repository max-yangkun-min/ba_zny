"""Shared validation for user-provided environment variables."""

from __future__ import annotations

import os
import re
from typing import Any

_RUNTIME_ENV_MAX_ENTRIES = 50
_RUNTIME_ENV_MAX_NAME_LEN = 128
_RUNTIME_ENV_MAX_VALUE_LEN = 4096
_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def coerce_runtime_env(value: Any) -> dict[str, str] | None:
    """校验环境变量对象，必须是扁平的 str->str。非法返回 None。"""
    if not isinstance(value, dict):
        return None
    if len(value) > _RUNTIME_ENV_MAX_ENTRIES:
        return None
    cleaned: dict[str, str] = {}
    for key, item in value.items():
        if not isinstance(key, str) or len(key) > _RUNTIME_ENV_MAX_NAME_LEN:
            return None
        if not _ENV_NAME_RE.match(key):
            return None
        if not isinstance(item, str) or len(item) > _RUNTIME_ENV_MAX_VALUE_LEN:
            return None
        if "\x00" in item:
            return None
        cleaned[key] = item
    return cleaned


def validate_retired_skill_sources() -> None:
    """Reject retired source configuration before any startup preparation."""
    if any(part.strip() for part in os.environ.get("BLADE_SKILL_PATHS", "").split(os.pathsep)):
        raise ValueError(
            "BLADE_SKILL_PATHS 已废弃；请从部署配置或 .env 中删除该变量，"
            "将技能发布到 Hub 后安装使用。现有会话技能快照会保留。"
        )
