"""Build X-Title header for OpenRouter app identification."""

from __future__ import annotations

import getpass
import logging
import os
import socket

logger = logging.getLogger(__name__)


def _get_version() -> str:
    try:
        from importlib.metadata import version

        return version("blade-agent")
    except Exception:
        return "unknown"


def build_app_title() -> str:
    try:
        if os.environ.get("BLADE_ENV") == "production":
            return f"Blade Agent v{_get_version()}"
        username = getpass.getuser()
        hostname = socket.gethostname()
        return f"Blade Agent dev ({username}@{hostname})"
    except Exception:
        logger.debug("failed to build app title", exc_info=True)
        return "Blade Agent"


def build_app_identity_headers() -> dict[str, str]:
    return {"X-Title": build_app_title()}
