"""Authenticated BSS mirror URL used by BA's HTTP and WebSocket proxies."""

from __future__ import annotations

import os
from collections.abc import Mapping
from urllib.parse import quote, urlsplit


def _panel_target(user_id: str, *, binding: Mapping[str, str | int] | None = None) -> tuple[str, dict[str, str]]:
    """Resolve URL and credential from the same placement generation."""
    from .cluster_route import resolve_sandbox_route

    route = resolve_sandbox_route(user_id) if binding is None else None
    panel = route.panel_endpoint if route is not None else os.environ.get("BLADE_SERVICE_SANDBOX_PANEL_URL", "").strip()
    if binding is not None:
        panel = str(binding.get("panelEndpoint", ""))
        if not panel and binding.get("nodeId"):
            raise RuntimeError("prepared BSS panel address is unavailable")
        if not panel:
            panel = os.environ.get("BLADE_SERVICE_SANDBOX_PANEL_URL", "").strip()
    if not panel:
        target = os.environ.get("BLADE_SERVICE_SANDBOX_URL", "").strip()
        if binding is not None:
            target = str(binding.get("grpcEndpoint", ""))
        parsed = urlsplit(target if "://" in target else "//" + target)
        if not parsed.hostname:
            raise RuntimeError("BSS panel address is unavailable")
        host = parsed.hostname
        if ":" in host:
            host = f"[{host}]"
        panel = f"http://{host}:9092"
    token = route.service_token if route is not None else os.environ.get("BLADE_SANDBOX_SERVICE_TOKEN", "").strip()
    if binding is not None:
        token = str(binding.get("serviceToken", ""))
    if not token:
        raise RuntimeError("BSS service credential is unavailable")
    return panel.rstrip('/'), {"Authorization": f"Bearer {token}"}


def preview_target(user_id: str, port: int) -> tuple[str, dict[str, str]]:
    from .app_ports import configured_app_port_range

    min_port, max_port = configured_app_port_range()
    if not min_port <= port <= max_port:
        raise ValueError("invalid development preview port")
    panel, headers = _panel_target(user_id)
    return f"{panel}/api/preview/{quote(user_id, safe='')}/{port}", headers


def mirror_target(kind: str, user_id: str, *, binding: Mapping[str, str | int] | None = None) -> tuple[str, dict[str, str]]:
    panel, headers = _panel_target(user_id, binding=binding)
    return f"{panel}/api/mirror/{quote(kind, safe='')}/{quote(user_id, safe='')}", headers


def mirror_base(kind: str, user_id: str) -> str:
    return mirror_target(kind, user_id)[0]


def mirror_auth_headers(user_id: str = "") -> dict[str, str]:
    if user_id:
        return mirror_target("browser", user_id)[1]
    token = os.environ.get("BLADE_SANDBOX_SERVICE_TOKEN", "").strip()
    if not token:
        raise RuntimeError("BSS service credential is unavailable")
    return {"Authorization": f"Bearer {token}"}
