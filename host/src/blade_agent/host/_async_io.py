"""Cancellation-safe helpers for consistency-critical blocking I/O."""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import Awaitable, Callable
from functools import partial
from typing import Any

async def run_sync_cancellation_safe(
    func: Callable[..., Any],
    /,
    *args: Any,
    **kwargs: Any,
) -> Any:
    """Run sync work off-loop without releasing callers before its thread exits.

    Cancelling ``asyncio.to_thread`` only cancels the awaiter, not the worker.
    Checkpoint callers hold a session reservation around this helper, so keep
    waiting through cancellation and re-raise only after the worker is done.
    """

    worker = asyncio.create_task(asyncio.to_thread(partial(func, *args, **kwargs)))
    return await _wait_cancellation_safe(worker)


async def run_async_cancellation_safe(awaitable: Awaitable[Any]) -> Any:
    """Finish a consistency-critical async operation before propagating cancel."""

    worker = asyncio.ensure_future(awaitable)
    return await _wait_cancellation_safe(worker)


async def _wait_cancellation_safe(worker: asyncio.Future[Any]) -> Any:
    cancelled = False
    while not worker.done():
        try:
            await asyncio.shield(worker)
        except asyncio.CancelledError:
            cancelled = True
        except Exception:
            if not cancelled:
                raise
            break
    if cancelled:
        with contextlib.suppress(asyncio.CancelledError, Exception):
            worker.result()
        raise asyncio.CancelledError
    return worker.result()
