"""Build X-Title / HTTP-Referer headers for OpenRouter app identification."""

from __future__ import annotations

import getpass
import logging
import os
import socket

logger = logging.getLogger(__name__)


def _header_safe_ascii(value: str) -> str:
    """HTTP header values must be ASCII for httpx."""
    return value.encode("ascii", errors="ignore").decode("ascii").strip()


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


def build_app_identity_headers() -> dict[str, str]:
    return {
        "X-Title": build_app_title(),
        "HTTP-Referer": "https://bladeai.com",
    }
