"""History sidecar guards. Reads never repair or migrate history files."""

from __future__ import annotations

import errno
import os
import stat
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator


def _open_history_lock(path: Path) -> int:
    """Open beneath directory FDs, rejecting symlinks at every component."""
    absolute = Path(os.path.abspath(path))
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open(absolute.anchor, flags)
    try:
        for part in absolute.parent.parts[1:]:
            try:
                child = os.open(part, flags, dir_fd=parent)
            except FileNotFoundError:
                try:
                    os.mkdir(part, mode=0o700, dir_fd=parent)
                except FileExistsError:
                    pass
                child = os.open(part, flags, dir_fd=parent)
            os.close(parent)
            parent = child
        fd = os.open(
            f".{absolute.name}.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW,
            0o600, dir_fd=parent,
        )
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            raise ValueError("History lock must be a regular file")
        return fd
    finally:
        os.close(parent)


@contextmanager
def try_history_guard(path: Path) -> Iterator[bool]:
    """Keep the R2 nonblocking sidecar lock until the whole action finishes.

    A busy session yields False. Do not call a Go history operation while held:
    Go would attempt to acquire this same lock again in another process.
    """
    if os.name == "nt":
        from .history_guard_windows import try_history_guard as windows_guard

        with windows_guard(path) as acquired:
            yield acquired
        return

    import fcntl

    fd = _open_history_lock(path)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno not in (errno.EACCES, errno.EAGAIN):
                raise
            yield False
            return
        yield True
    finally:
        os.close(fd)


@contextmanager
def history_process_lock(path: Path) -> Iterator[None]:
    """Standalone stores take the same nonblocking lock as the runner."""
    with try_history_guard(path) as acquired:
        if not acquired:
            raise BlockingIOError(errno.EWOULDBLOCK, "Session history is busy")
        yield
