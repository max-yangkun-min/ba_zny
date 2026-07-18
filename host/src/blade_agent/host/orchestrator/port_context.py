"""Helpers for rendering sandbox port context in prompts."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from ..solutions import PortMapping


def build_access_url(access_host: Any | None, host_port: int) -> str:
    scheme = getattr(access_host, "scheme", None)
    host = getattr(access_host, "host", None)
    if scheme not in {"http", "https"} or not isinstance(host, str) or not host:
        return ""
    return f"{scheme}://{host}:{host_port}"


def build_sandbox_port_mappings(
    session_manager: Any,
    session_id: str,
    access_host_resolver: Callable[[str], Any | None] | None,
) -> tuple[PortMapping, ...]:
    read_sandbox_ports = getattr(session_manager, "read_sandbox_ports", None)
    raw_sandbox_ports = read_sandbox_ports(session_id) if read_sandbox_ports else []
    access_host = access_host_resolver(session_id) if access_host_resolver is not None else None
    access_scheme = str(getattr(access_host, "scheme", "") or "")
    access_hostname = str(getattr(access_host, "host", "") or "")
    return tuple(
        PortMapping(
            container_port=int(port["container_port"]),
            host_port=int(port["host_port"]),
            access_url=build_access_url(access_host, int(port["host_port"])),
            access_scheme=access_scheme,
            access_host=access_hostname,
        )
        for port in raw_sandbox_ports
    )
