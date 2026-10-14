"""Cross-worker serialization for global BSS asset publication."""

from __future__ import annotations

import asyncio
import fcntl
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

from ._docker_threads import sandbox_support_to_thread

_local_lock = asyncio.Lock()


@asynccontextmanager
async def service_publish_lock(path: Path | None) -> AsyncIterator[None]:
    """Serialize publication across BA workers sharing the workspace volume.

    The in-process lock is also retained for providers created without an Engine
    workspace (mostly isolated tests and small embedding use cases).
    """
    if path is None:
        async with _local_lock:
            yield
        return

    await sandbox_support_to_thread(path.parent.mkdir, parents=True, exist_ok=True)
    fd = await sandbox_support_to_thread(os.open, path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                await asyncio.sleep(0.05)
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)
