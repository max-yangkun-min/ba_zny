"""Helpers for rendering sandbox port context in prompts."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from .. import app_domain
from ..solutions import PortMapping


def build_access_origin(access_host: Any | None) -> str:
    origin = getattr(access_host, "origin", None)
    if isinstance(origin, str) and origin:
        return origin
    scheme = getattr(access_host, "scheme", None)
    host = getattr(access_host, "host", None)
    port = getattr(access_host, "port", None)
    if scheme not in {"http", "https"} or not isinstance(host, str) or not host:
        return ""
    suffix = f":{port}" if isinstance(port, int) else ""
    return f"{scheme}://{host}{suffix}"


def build_access_url(access_host: Any | None, host_port: int) -> str:
    scheme = getattr(access_host, "scheme", None)
    host = getattr(access_host, "host", None)
    if scheme not in {"http", "https"} or not isinstance(host, str) or not host:
        return ""
    return f"{scheme}://{host}:{host_port}"


def build_port_access_url(
    access_host: Any | None,
    session_id: str,
    host_port: int,
    inventory_entry: dict[str, str],
) -> str:
    registered_url = str(inventory_entry.get("preview_url") or "")
    origin = build_access_origin(access_host)
    gateway = app_domain.sandbox_port_url(host_port, session_id, request_origin=origin)
    if gateway:
        if not registered_url:
            return gateway
        registered = urlsplit(registered_url)
        path = app_domain.sandbox_port_local_path(registered_url, session_id, host_port, request_origin=origin)
        base = urlsplit(gateway)
        return urlunsplit((base.scheme, base.netloc, path, registered.query, registered.fragment))
    if registered_url:
        host = str(getattr(access_host, "host", "") or "")
        if "{HOST}" not in registered_url:
            return registered_url
        if host:
            parsed = urlsplit(registered_url)
            scheme = getattr(access_host, "scheme", None)
            if scheme in {"http", "https"}:
                parsed = parsed._replace(scheme=scheme)
            parsed = parsed._replace(netloc=parsed.netloc.replace("{HOST}", host))
            return urlunsplit(parsed)
    return app_domain.sandbox_port_url(host_port, session_id) or build_access_url(
        access_host, host_port
    )


def build_sandbox_port_mappings(
    session_manager: Any,
    session_id: str,
    access_host_resolver: Callable[[str], Any | None] | None,
) -> tuple[PortMapping, ...]:
    read_sandbox_ports = getattr(session_manager, "read_sandbox_ports", None)
    raw_sandbox_ports = read_sandbox_ports(session_id) if read_sandbox_ports else []
    access_host = (
        access_host_resolver(session_id) if access_host_resolver is not None else None
    )
    access_scheme = str(getattr(access_host, "scheme", "") or "")
    access_hostname = str(getattr(access_host, "host", "") or "")
    inventory_reader = getattr(session_manager, "port_inventory_for_session", None)
    inventory = inventory_reader(session_id) if callable(inventory_reader) else {}
    if inventory is None:
        return ()
    mappings = []
    for port in raw_sandbox_ports:
        host_port = int(port["host_port"])
        entry = inventory.get(host_port, {})
        access_url = build_port_access_url(access_host, session_id, host_port, entry)
        mappings.append(
            PortMapping(
                container_port=int(port["container_port"]),
                host_port=host_port,
                access_url=access_url,
                via_gateway=app_domain.is_sandbox_port_gateway_url(access_url, request_origin=build_access_origin(access_host)),
                access_scheme=access_scheme,
                access_host=access_hostname,
                state=str(entry.get("state", "available")),
                command=str(entry.get("command", "")),
            )
        )
    return tuple(mappings)
