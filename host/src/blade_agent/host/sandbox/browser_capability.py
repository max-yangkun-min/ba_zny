"""Read browser policy without allocating or waking a sandbox."""
from __future__ import annotations

import os
from collections.abc import Mapping
from urllib.parse import quote

import httpx

from .blocking_io import sandbox_support_to_thread


async def read_browser_capability(user_id: str, *, binding: Mapping[str, str | int] | None = None) -> dict[str, object]:
    base = os.environ.get("BLADE_SANDBOX_CLUSTER_URL", "").strip().rstrip("/")
    if base:
        token = os.environ.get("BLADE_OS_SERVICE_TOKEN", "").strip()
        url = f"{base}/api/v1/sandbox-cluster/browser-policy/{quote(user_id, safe='')}"
        headers = {"Authorization": f"Bearer {token}"}
    else:
        from ._bss_mirror import _panel_target
        panel, headers = await sandbox_support_to_thread(_panel_target, user_id, binding=binding)
        url = f"{panel}/api/browser-policy/{quote(user_id, safe='')}"
    # Loading CA certificates performs synchronous disk reads and parsing.
    ssl_context = await sandbox_support_to_thread(httpx.create_ssl_context, trust_env=True)
    async with httpx.AsyncClient(timeout=5, trust_env=False, verify=ssl_context) as client:
        response = await client.get(url, headers=headers)
        response.raise_for_status()
        data = response.json()
    if not isinstance(data, dict) or type(data.get("enabled")) is not bool or not isinstance(data.get("source"), str) or not data["source"]:
        raise ValueError("invalid browser capability policy")
    return {key: data.get(key, "") for key in ("enabled", "source", "reason", "revision")}
