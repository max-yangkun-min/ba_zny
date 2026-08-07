"""Runtime access host helpers for session preview URLs."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse


@dataclass(frozen=True, slots=True)
class SessionAccessHost:
    scheme: str
    host: str


class SessionAccessHostStore:
    """Session-scoped runtime access hosts, refreshed by socket connections."""

    def __init__(self) -> None:
        self._store: dict[str, SessionAccessHost] = {}
        self._latest: SessionAccessHost | None = None

    def set(self, session_id: str, access_host: SessionAccessHost) -> None:
        self._store[session_id] = access_host
        self._latest = access_host

    def get(self, session_id: str) -> SessionAccessHost | None:
        """取这个会话的对外访问地址；没有就回退到最近一次见到的那个。

        这里存的是"用户是从哪个地址访问本 Server 的"，靠 Socket.IO 握手刷新，进程重启
        即清空。没有回退的话，Server 重启后、用户还没重新打开那个会话页面的这段时间里，
        沙盒浏览器的登录态就会漏掉用户实际访问用的地址（线上表现是只注入了容器内部的
        host.docker.internal，授权页所在的对外地址一个都没有）。

        回退是安全的：这些地址都是同一个 Server 的不同外部名字，不区分用户。
        """
        return self._store.get(session_id) or self._latest

    def clear(self, session_id: str) -> None:
        self._store.pop(session_id, None)


def extract_session_access_host(environ: dict[str, Any]) -> SessionAccessHost | None:
    """Extract the user-visible host from a Socket.IO handshake environ."""

    host_source = (
        _first_header_value(environ.get("HTTP_X_FORWARDED_HOST"))
        or _first_header_value(environ.get("HTTP_HOST"))
        or _host_from_origin(environ.get("HTTP_ORIGIN"))
    )
    host = _normalize_host(host_source)
    if not host:
        return None
    return SessionAccessHost(scheme=_extract_scheme(environ), host=host)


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


def _normalize_host(value: str | None) -> str | None:
    if not value:
        return None
    parsed = urlparse(f"//{value}")
    hostname = parsed.hostname
    if not hostname:
        return None
    if ":" in hostname and not hostname.startswith("["):
        return f"[{hostname}]"
    return hostname
