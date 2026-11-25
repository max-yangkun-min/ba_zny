"""Build X-Title / HTTP-Referer headers for OpenRouter app identification."""

from __future__ import annotations

import getpass
import logging
import os
import re
import socket

logger = logging.getLogger(__name__)

_DOMAIN_LABEL_INVALID_CHARS = re.compile(r"[^a-zA-Z0-9]+")


def _header_safe_ascii(value: str) -> str:
    """HTTP header values must be ASCII for httpx."""
    return value.encode("ascii", errors="ignore").decode("ascii").strip()


def _domain_label(value: str) -> str:
    """DNS labels only allow ASCII letters, digits and hyphens."""
    ascii_value = _header_safe_ascii(value)
    return _DOMAIN_LABEL_INVALID_CHARS.sub("-", ascii_value).strip("-").lower()


def build_app_title() -> str:
    try:
        version = os.environ.get("BLADE_AGENT_VERSION", "")
        if version:
            return _header_safe_ascii(f"Blade Agent {version}") or "Blade Agent"
        username = getpass.getuser()
        hostname = socket.gethostname()
        return _header_safe_ascii(f"Blade Agent dev ({username}@{hostname})")
    except Exception:
        logger.debug("failed to build app title", exc_info=True)
        return "Blade Agent"


def build_app_referer() -> str:
    try:
        version = os.environ.get("BLADE_AGENT_VERSION", "")
        if version:
            label = _domain_label(version)
        else:
            username = getpass.getuser()
            hostname = socket.gethostname()
            label = _domain_label(f"{username}-{hostname}")
        return f"https://{label}.bladeai.com" if label else "https://bladeai.com"
    except Exception:
        logger.debug("failed to build app referer", exc_info=True)
        return "https://bladeai.com"


def build_app_identity_headers() -> dict[str, str]:
    return {
        "X-Title": build_app_title(),
        "HTTP-Referer": build_app_referer(),
    }


def merge_app_identity_headers(
    extra_headers: dict[str, str] | None = None,
) -> dict[str, str]:
    headers = build_app_identity_headers()
    names = {name.lower(): name for name in headers}
    for name, value in (extra_headers or {}).items():
        lower = name.lower()
        canonical = names.get(lower, name)
        if lower not in {"x-title", "http-referer"} or value.strip():
            headers[canonical] = value
            names[lower] = canonical
    return headers
