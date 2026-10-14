"""Authenticated BSS mirror URL used by BA's HTTP and WebSocket proxies."""

from __future__ import annotations

import os
from urllib.parse import quote, urlsplit


def mirror_base(kind: str, user_id: str) -> str:
    panel = os.environ.get("BLADE_SERVICE_SANDBOX_PANEL_URL", "").strip()
    if not panel:
        target = os.environ.get("BLADE_SERVICE_SANDBOX_URL", "").strip()
        parsed = urlsplit(target if "://" in target else "//" + target)
        if not parsed.hostname:
            raise RuntimeError("BSS panel address is unavailable")
        host = parsed.hostname
        if ":" in host:
            host = f"[{host}]"
        panel = f"http://{host}:9092"
    return f"{panel.rstrip('/')}/api/mirror/{quote(kind, safe='')}/{quote(user_id, safe='')}"


def mirror_auth_headers() -> dict[str, str]:
    token = os.environ.get("BLADE_SANDBOX_SERVICE_TOKEN", "").strip()
    if not token:
        raise RuntimeError("BSS service credential is unavailable")
    return {"Authorization": f"Bearer {token}"}
