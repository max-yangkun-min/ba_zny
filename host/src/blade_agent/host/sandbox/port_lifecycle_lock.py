"""Per-user sandbox port lifecycle lock shared by workers on one host."""

from __future__ import annotations

import asyncio
import errno
import hashlib
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

from ._docker_threads import sandbox_support_to_thread

LOCK_TIMEOUT_SECONDS = 120


def _acquire(root: Path, user_id: str, wait: float) -> int | None:
    lock_dir = root / ".sandbox-port-locks"
    lock_dir.mkdir(parents=True, exist_ok=True)
    name = hashlib.sha256(user_id.encode("utf-8")).hexdigest()
    fd = os.open(lock_dir / f"{name}.lock", os.O_CREAT | os.O_RDWR, 0o600)
    deadline = time.monotonic() + wait
    try:
        while True:
            try:
                if os.name == "nt":
                    import msvcrt

                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return fd
            except OSError as exc:
                if exc.errno not in {errno.EACCES, errno.EAGAIN}:
                    raise
                if time.monotonic() >= deadline:
                    os.close(fd)
                    return None
                time.sleep(0.05)
    except BaseException:
        os.close(fd)
        raise


def _release(fd: int) -> None:
    try:
        if os.name == "nt":
            import msvcrt

            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


@asynccontextmanager
async def user_port_lifecycle_lock(root: Path, user_id: str) -> AsyncIterator[None]:
    """Wait off-loop without filling the support pool with lock waiters."""
    deadline = time.monotonic() + LOCK_TIMEOUT_SECONDS
    while True:
        pending = asyncio.create_task(sandbox_support_to_thread(_acquire, root, user_id, 0.2))
        try:
            fd = await asyncio.shield(pending)
        except asyncio.CancelledError:
            fd = await pending
            if fd is not None:
                _release(fd)
            raise
        if fd is not None:
            break
        if time.monotonic() >= deadline:
            raise TimeoutError(f"sandbox port lifecycle lock timed out for {user_id}")
        await asyncio.sleep(0.05)
    try:
        yield
    finally:
        # LOCK_UN is immediate; releasing on-loop avoids support-pool starvation.
        _release(fd)
