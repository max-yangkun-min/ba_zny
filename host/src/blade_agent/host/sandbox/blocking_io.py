"""Dedicated executor for sandbox asset/file work, isolated from chat's default executor."""

from __future__ import annotations

import asyncio
import contextvars
import functools
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, TypeVar

_T = TypeVar("_T")

SANDBOX_SUPPORT_MAX_WORKERS = 32

_SANDBOX_SUPPORT_EXECUTOR = ThreadPoolExecutor(
    max_workers=SANDBOX_SUPPORT_MAX_WORKERS,
    thread_name_prefix="blade-sandbox-support",
)


async def _run_on(
    executor: ThreadPoolExecutor, func: Callable[..., _T], args: Any, kwargs: Any
) -> _T:
    loop = asyncio.get_running_loop()
    context = contextvars.copy_context()
    call = functools.partial(context.run, func, *args, **kwargs)
    return await loop.run_in_executor(executor, call)


async def sandbox_support_to_thread(
    func: Callable[..., _T], /, *args: Any, **kwargs: Any
) -> _T:
    """Run the sandbox layer's non-Docker blocking work on its own pool."""
    return await _run_on(_SANDBOX_SUPPORT_EXECUTOR, func, args, kwargs)
