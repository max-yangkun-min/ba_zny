"""OAuth capability snapshots; resource services remain the enforcement boundary."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone, timedelta
from threading import Lock
from urllib.parse import quote

import httpx

from . import deps

_cache: dict[tuple[str, str, str], dict] = {}
_lock = Lock()


def user_capabilities(user_id: str) -> dict:
    """Blocking cold-path query. Async callers must use to_thread."""
    config = deps.get_auth().config.oauth
    subject = deps.get_user_db().get_casdoor_subject_for_user(user_id) or ""
    endpoint = config.internal_endpoint.rstrip("/")
    key = (endpoint, config.service_key, subject)
    now = datetime.now(timezone.utc)
    with _lock:
        cached = _cache.get(key)
        if (
            cached
            and datetime.fromisoformat(cached["expires_at"].replace("Z", "+00:00"))
            > now
        ):
            return dict(cached)
        _cache.pop(key, None)
    unknown = {
        "status": "unknown",
        "capabilities": [],
        "expires_at": (now + timedelta(seconds=3)).isoformat(),
    }

    def unavailable():
        with _lock:
            _cache[key] = unknown
        return dict(unknown)

    if not endpoint or not config.service_key or not subject:
        return unavailable()
    try:
        response = httpx.get(
            f"{endpoint}/api/v1/internal/capabilities/users/{quote(subject, safe='')}",
            headers={"Authorization": f"Bearer {config.service_key}"},
            timeout=3.0,
        )
        response.raise_for_status()
        data = response.json()
        expiry = datetime.fromisoformat(data["expires_at"].replace("Z", "+00:00"))
        values = data["capabilities"]
        if (
            data["user_id"] != subject
            or not isinstance(values, list)
            or not all(isinstance(v, str) for v in values)
        ):
            return unavailable()
        # Never extend the authority's absolute expiry, including across failures.
        if expiry.tzinfo is None or expiry <= now:
            return unavailable()
        result = {
            "status": "known",
            "capabilities": values,
            "expires_at": min(expiry, now + timedelta(seconds=30)).isoformat(),
        }
        with _lock:
            if len(_cache) >= 512:
                _cache.clear()
            _cache[key] = result
        return dict(result)
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        return unavailable()


async def get_user_capabilities(user_id: str) -> dict:
    return await asyncio.to_thread(user_capabilities, user_id)
