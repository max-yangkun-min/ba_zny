"""Sentry 过滤：丢掉已知噪声，并对同类错误做进程内封顶。

Sentry 自己没有 per-issue cap。探测类 5xx 一旦被 Starlette integration
收成 error，前端轮询就会按请求频率把额度打穿。
"""

from __future__ import annotations

import os
import time
from collections import deque
from threading import Lock
from typing import Any

from blade_agent.server.sdk_version import server_version

HOURLY_CAP = 20
_WINDOW_SEC = 3600.0

_IGNORED_EXC_TYPES = frozenset({"WebSocketDisconnect"})
_IGNORED_MESSAGE_PARTS = (
    "browserd 不可达",
    "Missing requestHandler",
    "浏览器镜像尚未就绪",
)


class _HourlyCap:
    def __init__(self, limit: int = HOURLY_CAP, window_sec: float = _WINDOW_SEC) -> None:
        self.limit = limit
        self.window_sec = window_sec
        self._hits: dict[str, deque[float]] = {}
        self._lock = Lock()
        self._next_sweep = 0.0

    def allow(self, key: str, now: float) -> bool:
        with self._lock:
            queue = self._hits.get(key)
            if queue is None:
                queue = deque()
                self._hits[key] = queue
            cutoff = now - self.window_sec
            while queue and queue[0] <= cutoff:
                queue.popleft()
            if now >= self._next_sweep:
                self._sweep_expired(cutoff, keep=key)
                self._next_sweep = now + 60.0
            if len(queue) >= self.limit:
                return False
            queue.append(now)
            return True

    def _sweep_expired(self, cutoff: float, keep: str) -> None:
        stale = [
            name
            for name, queue in self._hits.items()
            if name != keep and (not queue or queue[-1] <= cutoff)
        ]
        for name in stale:
            self._hits.pop(name, None)

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()


_cap = _HourlyCap()


def reset_sentry_caps() -> None:
    _cap.reset()


def reset_sentry_caps_for_tests() -> None:
    reset_sentry_caps()


def _now() -> float:
    return time.monotonic()


def _exception_name_and_message(event: dict[str, Any], hint: dict[str, Any]) -> tuple[str, str]:
    exc_info = hint.get("exc_info")
    if isinstance(exc_info, tuple) and len(exc_info) >= 2 and exc_info[1] is not None:
        exc = exc_info[1]
        return type(exc).__name__, str(exc)

    values = (event.get("exception") or {}).get("values") or []
    if values:
        first = values[0] or {}
        return str(first.get("type") or "Error"), str(first.get("value") or "")

    return str(event.get("logger") or "event"), str(event.get("message") or "")


def _message_stem(message: str) -> str:
    """去掉易变尾巴，但保留 HTTPException 的 detail，避免所有 502 并成一桶。

    FastAPI 的 str(HTTPException) 形如 ``502: Failed to request skill registry``。
    若按第一个冒号切开，所有 502 都会变成 ``HTTPException:502``。
    状态码前缀丢掉后，再按后续文案的第一个冒号切可变细节。
    """
    text = message.strip()
    if len(text) >= 4 and text[:3].isdigit() and text[3:5] == ": ":
        text = text[5:]
    return text.split(":", 1)[0].strip()[:80]


def event_fingerprint(event: dict[str, Any], hint: dict[str, Any]) -> str:
    """按异常类型 + 文案主干分组，避免同一类错误因细节不同各开一个桶。"""
    name, message = _exception_name_and_message(event, hint)
    return f"{name}:{_message_stem(message)}"


def _is_ignored(event: dict[str, Any], hint: dict[str, Any]) -> bool:
    name, message = _exception_name_and_message(event, hint)
    if name in _IGNORED_EXC_TYPES:
        return True
    return any(part in message for part in _IGNORED_MESSAGE_PARTS)


def before_send(event, hint):
    if _is_ignored(event, hint):
        return None
    if not _cap.allow(event_fingerprint(event, hint), _now()):
        return None
    return event


def sentry_release() -> str:
    # 与侧栏徽章同源：发版流水线把同一份 tag（含 v 前缀）写进
    # BLADE_AGENT_VERSION / VITE_APP_VERSION。这里不走 server_version() 的去 v，
    # 否则前后端 Sentry release 对不上，按版本过滤会漏一边。
    return (os.environ.get("BLADE_AGENT_VERSION") or "").strip() or server_version()


def sentry_environment(release: str | None = None, configured: str | None = None) -> str:
    chosen = (configured if configured is not None else os.environ.get("SENTRY_ENVIRONMENT") or "").strip()
    if chosen:
        return chosen
    current = release if release is not None else sentry_release()
    return "development" if current in {"development", "DEV"} else "production"


def validate_sentry_dsn(dsn: str) -> str:
    """空值表示关闭；非空必须是 Sentry 能解析的 DSN。"""
    cleaned = dsn.strip()
    if not cleaned:
        return ""
    from sentry_sdk.utils import BadDsn, Dsn

    try:
        Dsn(cleaned)
    except BadDsn as exc:
        raise ValueError("Sentry DSN 无效") from exc
    return cleaned


def apply_sentry_settings(dsn: str, environment: str = "") -> None:
    """按当前配置重配进程内 SDK。空 DSN 关闭上报，不用重启。"""
    import sentry_sdk

    cleaned = validate_sentry_dsn(dsn)
    client = sentry_sdk.get_client()
    if client.is_active():
        client.close(timeout=2.0)
        sentry_sdk.get_global_scope().set_client(None)
    reset_sentry_caps()
    if not cleaned:
        return

    from sentry_sdk.integrations.fastapi import FastApiIntegration
    from sentry_sdk.integrations.starlette import StarletteIntegration

    release = sentry_release()
    sentry_sdk.init(
        dsn=cleaned,
        release=release,
        environment=sentry_environment(release, configured=environment),
        integrations=[StarletteIntegration(), FastApiIntegration()],
        traces_sample_rate=0.1,
        before_send=before_send,
    )
    sentry_sdk.set_tag("blade.version", release)


def init_sentry(dsn: str) -> None:
    apply_sentry_settings(dsn, os.environ.get("SENTRY_ENVIRONMENT") or "")
