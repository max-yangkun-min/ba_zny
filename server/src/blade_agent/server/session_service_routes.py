"""Worker labels and session path extraction; session ownership is retired.

Existing session_service_routes rows are intentionally neither read nor removed.
"""
from __future__ import annotations
import os
import re
from urllib.parse import urlparse

_SESSION_PATH_RES = (
    re.compile(r"^/api/sessions/([^/?#]+)(?:/|$)"),
    re.compile(r"^/api/browser-extension/sessions/([^/?#]+)(?:/|$)"),
)


def current_service_url_from_env() -> str | None:
    """Return this BA service URL from env, or None when routing is disabled."""

    explicit = os.environ.get("BLADE_AGENT_SERVICE_URL", "").strip()
    if explicit:
        return _normalize_service_url(explicit)
    return None


def extract_session_id_from_path(path: str) -> str | None:
    for pattern in _SESSION_PATH_RES:
        match = pattern.match(path)
        if match is None:
            continue
        session_id = match.group(1).strip()
        return session_id or None
    return None


def _normalize_service_url(value: str) -> str:
    raw = value.strip().rstrip("/")
    if not raw:
        raise ValueError("service url is empty")
    if "://" not in raw:
        raw = f"http://{raw}"
    parsed = urlparse(raw)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError(f"invalid service url: {value!r}")
    return raw
