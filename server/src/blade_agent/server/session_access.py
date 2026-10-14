"""Runtime access host helpers for session preview URLs."""

from __future__ import annotations

import re
import json
import os
import tempfile
from pathlib import Path
from dataclasses import asdict
from dataclasses import dataclass
from ipaddress import IPv6Address
from typing import Any
from urllib.parse import urlparse


@dataclass(frozen=True, slots=True)
class SessionAccessHost:
    scheme: str
    host: str
    port: int | None = None

    @property
    def origin(self) -> str:
        suffix = f":{self.port}" if self.port is not None else ""
        return f"{self.scheme}://{self.host}{suffix}"


class SessionAccessHostStore:
    """Session-scoped runtime access hosts, refreshed by socket connections."""

    def __init__(self, workspace: Path) -> None:
        self._root = workspace / ".resource-meta"

    def _path(self, session_id: str) -> Path:
        if not session_id or session_id in {".", ".."} or "/" in session_id or "\\" in session_id:
            raise ValueError("Invalid session ID")
        return self._root / session_id / "access-host.json"

    def set(self, session_id: str, access_host: SessionAccessHost) -> None:
        # All workers see the latest observed origin. Atomic replace keeps a
        # concurrent Context reader from observing a partially written file.
        path = self._path(session_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, temporary = tempfile.mkstemp(prefix=".access-host-", dir=path.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                json.dump(asdict(access_host), stream)
            os.replace(temporary, path)
        finally:
            Path(temporary).unlink(missing_ok=True)

    def get(self, session_id: str) -> SessionAccessHost | None:
        try:
            return SessionAccessHost(**json.loads(self._path(session_id).read_text(encoding="utf-8")))
        except (FileNotFoundError, json.JSONDecodeError, TypeError):
            return None

    def clear(self, session_id: str) -> None:
        self._path(session_id).unlink(missing_ok=True)


def extract_session_access_host(environ: dict[str, Any]) -> SessionAccessHost | None:
    """Extract the user-visible host from a Socket.IO handshake environ."""

    forwarded_host = _first_header_value(environ.get("HTTP_X_FORWARDED_HOST"))
    forwarded_proto = _first_header_value(environ.get("HTTP_X_FORWARDED_PROTO"))
    host_source = (
        forwarded_host
        or _first_header_value(environ.get("HTTP_HOST"))
        or _host_from_origin(environ.get("HTTP_ORIGIN"))
    )
    authority = _normalize_authority(host_source)
    if authority is None:
        return None
    host, port = authority
    has_forwarding_metadata = forwarded_host is not None or forwarded_proto in {
        "http",
        "https",
    }
    if has_forwarding_metadata and port is None:
        forwarded_port = _first_header_value(environ.get("HTTP_X_FORWARDED_PORT"))
        if forwarded_port is not None:
            port = _normalize_port(forwarded_port)
            if port is None:
                return None
    return SessionAccessHost(scheme=_extract_scheme(environ), host=host, port=port)


def _extract_scheme(environ: dict[str, Any]) -> str:
    raw_proto = _first_header_value(environ.get("HTTP_X_FORWARDED_PROTO"))
    if raw_proto in {"http", "https"}:
        return raw_proto
    origin = environ.get("HTTP_ORIGIN")
    if isinstance(origin, str):
        parsed = urlparse(origin)
        if parsed.scheme in {"http", "https"}:
            return parsed.scheme
    return "http"


def _first_header_value(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    first = value.split(",", 1)[0].strip()
    return first or None


def _host_from_origin(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    parsed = urlparse(value)
    return parsed.netloc or None


def _normalize_port(value: str) -> int | None:
    if not value.isascii() or not value.isdigit():
        return None
    port = int(value)
    return port if 0 < port <= 65535 else None


def _normalize_authority(value: str | None) -> tuple[str, int | None] | None:
    if not value:
        return None
    parsed = urlparse(f"//{value}")
    if (
        parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
    ):
        return None
    hostname = parsed.hostname
    if not hostname:
        return None
    try:
        port = parsed.port
    except ValueError:
        return None
    if ":" in hostname:
        try:
            IPv6Address(hostname)
        except ValueError:
            return None
        hostname = f"[{hostname}]"
    else:
        try:
            ascii_hostname = hostname.encode("idna").decode("ascii")
        except UnicodeError:
            return None
        if not re.fullmatch(r"[A-Za-z0-9._-]+", ascii_hostname):
            return None
        hostname = ascii_hostname.lower()
    return hostname, port
