from __future__ import annotations

from blade_agent.host.service_endpoints import optional_service_url


def normalized_registry_url(value: str | None = None) -> str:
    if value is None:
        raw_value = optional_service_url("hub") or ""
    else:
        raw_value = value
    normalized = raw_value.strip()
    return normalized.rstrip("/")


def registry_enabled(value: str | None = None) -> bool:
    return bool(normalized_registry_url(value))
