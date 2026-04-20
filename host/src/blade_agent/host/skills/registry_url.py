from __future__ import annotations

import os


def normalized_registry_url(value: str | None = None) -> str:
    raw_value = os.environ.get("SKILL_REGISTRY_URL", "") if value is None else value
    normalized = raw_value.strip()
    return normalized.rstrip("/")


def registry_enabled(value: str | None = None) -> bool:
    return bool(normalized_registry_url(value))
