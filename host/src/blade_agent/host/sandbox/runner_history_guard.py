"""Hold every authoritative user-session sidecar across sandbox maintenance."""
from __future__ import annotations

import asyncio
from collections.abc import Callable
from contextlib import ExitStack, asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

from ..sessions.image_migration import try_history_guard
from ._docker_threads import sandbox_support_to_thread

HistoryPathsForUser = Callable[[str], list[tuple[str, Path]]]


@asynccontextmanager
async def idle_user_histories(
    user_id: str, paths_for_user: HistoryPathsForUser | None,
) -> AsyncIterator[bool]:
    """Caller owns the user lifecycle lock; destructive awaits must be shielded.

    Missing authority is not evidence that the user's shared container is idle.
    Paths are freshly enumerated inside that lifecycle lock, never from labels.
    """
    if not user_id or paths_for_user is None:
        yield False
        return

    def acquire() -> tuple[ExitStack, bool]:
        stack = ExitStack()
        try:
            paths = dict(paths_for_user(user_id))
            for session_id in sorted(paths):
                if not stack.enter_context(try_history_guard(paths[session_id])):
                    stack.close()
                    return stack, False
            return stack, True
        except BaseException:
            stack.close()
            raise

    acquiring = asyncio.create_task(sandbox_support_to_thread(acquire))
    cancelled = False
    while True:
        try:
            stack, acquired = await asyncio.shield(acquiring)
            break
        except asyncio.CancelledError:
            cancelled = True
    if cancelled:
        stack.close()
        raise asyncio.CancelledError
    try:
        yield acquired
    finally:
        # Closing sidecar FDs is immediate and cannot starve behind Docker IO.
        stack.close()
