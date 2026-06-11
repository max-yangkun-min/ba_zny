"""Build X-Title / HTTP-Referer headers for OpenRouter app identification."""

from __future__ import annotations

import getpass
import logging
import os
import socket

logger = logging.getLogger(__name__)


def build_app_title() -> str:
    try:
        version = os.environ.get("BLADE_AGENT_VERSION", "")
        if version:
            return f"Blade Agent {version}"
        username = getpass.getuser()
        hostname = socket.gethostname()
        return f"Blade Agent dev ({username}@{hostname})"
    except Exception:
        logger.debug("failed to build app title", exc_info=True)
        return "Blade Agent"


def build_app_identity_headers() -> dict[str, str]:
    return {
        "X-Title": build_app_title(),
        "HTTP-Referer": "https://bladeai.com",
    }
