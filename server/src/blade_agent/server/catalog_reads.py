"""Coalesce identical in-flight reads only. Never serve saved authorization results."""
from __future__ import annotations

import asyncio
import hashlib
import logging
import random
from collections.abc import Awaitable, Callable
from time import monotonic
from typing import Any, TypeVar

import httpx
from fastapi import HTTPException

log = logging.getLogger(__name__)
T = TypeVar("T")
_pending: dict[tuple, asyncio.Task[Any]] = {}


async def _read(kind: str, fetch: Callable[[float], Awaitable[T]], budget: float) -> T:
    start = monotonic()
    deadline = start + budget
    status = 500
    attempt = 0
    try:
        async with asyncio.timeout(budget):
            for attempt in (1, 2):
                try:
                    result = await fetch(max(0.01, deadline - monotonic()))
                    status = 200
                    return result
                except (httpx.HTTPError, HTTPException, ValueError) as exc:
                    if isinstance(exc, httpx.HTTPStatusError):
                        status = exc.response.status_code
                    elif isinstance(exc, HTTPException):
                        status = exc.status_code
                    elif isinstance(exc, httpx.TimeoutException):
                        status = 504
                    else:
                        status = 502
                    transient = status in (502, 503, 504) and not isinstance(exc, ValueError)
                    if attempt == 1 and transient and deadline - monotonic() > 0.5:
                        log.info("catalog_retry kind=%s status=%d", kind, status)
                        await asyncio.sleep(random.uniform(0.12, 0.28))
                        continue
                    if isinstance(exc, HTTPException):
                        raise
                    raise HTTPException(status, "列表暂时无法加载，请稍后重试") from exc
    except TimeoutError as exc:
        status = 504
        raise HTTPException(504, "加载列表超时，请稍后重试") from exc
    finally:
        log.log(logging.INFO if status == 200 else logging.WARNING,
                "catalog_read kind=%s status=%d attempts=%d duration_ms=%.1f",
                kind, status, attempt, (monotonic() - start) * 1000)
    raise AssertionError("unreachable")


async def read_catalog(kind: str, user_id: str, token: str | None, params: tuple,
                       fetch: Callable[[float], Awaitable[T]], *, budget: float = 10) -> T:
    if not token:
        raise HTTPException(401, "请先登录")
    # One event loop per worker. Never put a bearer token or a user ID in logs.
    key = (asyncio.get_running_loop(), kind, user_id, hashlib.sha256(token.encode()).digest(), params)
    task = _pending.get(key)
    if task is None or task.done():
        task = asyncio.create_task(_read(kind, fetch, budget))
        _pending[key] = task

        def release(done: asyncio.Task[Any]) -> None:
            if _pending.get(key) is done:
                del _pending[key]
            if not done.cancelled():
                done.exception()  # All waiters might have disconnected.

        task.add_done_callback(release)
    else:
        log.debug("catalog_join kind=%s", kind)
    # A disconnected waiter must not cancel the read for the other waiters.
    return await asyncio.shield(task)
