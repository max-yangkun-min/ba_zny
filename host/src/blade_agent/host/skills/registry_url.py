from __future__ import annotations

import os


def normalized_registry_url(value: str | None = None) -> str:
    # blade-hub 改名后优先读 BLADE_HUB_URL,回退旧 SKILL_REGISTRY_URL 兼容存量部署。
    # 先 strip 再 or:避免 BLADE_HUB_URL=" "(空格)压住有效的旧名回退值。
    raw_value = (
        os.environ.get("BLADE_HUB_URL", "").strip()
        or os.environ.get("SKILL_REGISTRY_URL", "").strip()
    ) if value is None else value
    normalized = raw_value.strip()
    return normalized.rstrip("/")


def registry_enabled(value: str | None = None) -> bool:
    return bool(normalized_registry_url(value))
