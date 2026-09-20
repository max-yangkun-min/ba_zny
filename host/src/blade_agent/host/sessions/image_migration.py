"""Lazy image migration under the same cross-process lock as history appends."""

from __future__ import annotations

import json
import os
import re
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

from .image_assets import ImageAssetStore, atomic_write


@contextmanager
def history_process_lock(path: Path) -> Iterator[None]:
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = path.with_name(f".{path.name}.lock")
    flags = os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(lock_path, flags | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        fd = os.open(lock_path, flags)
    try:
        if os.name == "nt":
            import msvcrt

            if os.fstat(fd).st_size == 0:
                os.write(fd, b"\0")
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
        else:
            import fcntl

            fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def migrate_locked(path: Path, store: ImageAssetStore) -> bytes:
    """Caller holds history_process_lock. Preserve untouched/corrupt lines verbatim."""
    if not path.exists():
        return b""
    original = path.read_bytes()
    if not _needs_migration(original, store.session_id):
        return original
    original.decode("utf-8")  # Fail before replacing any bytes of an invalid history.
    lines = original.splitlines(keepends=True)
    changed = False
    result = []
    for line in lines:
        if not _needs_migration(line, store.session_id):
            result.append(line)
            continue
        try:
            entry = json.loads(line)
        except (ValueError, UnicodeDecodeError):
            result.append(line)
            continue
        updated = store.externalize(entry)
        if updated != entry:
            result.append(json.dumps(updated, ensure_ascii=False).encode() + b"\n")
            changed = True
        else:
            result.append(line)
    if changed:
        updated_bytes = b"".join(result)
        atomic_write(path, updated_bytes)
        return updated_bytes
    return original


_IMAGE_TYPE = re.compile(rb'"type"\s*:\s*"(image|image_url)"')


def _needs_migration(data: bytes, session_id: str) -> bool:
    # Only candidate image nodes reach JSON decoding/externalize. Escaped prose
    # and unrelated encoding fields must not cause another migration pass.
    image_types = {match[1] for match in _IMAGE_TYPE.finditer(data)}
    if not image_types:
        return False
    if b"image" in image_types:
        return True
    if b"data:image/" in data:
        return True
    return any(
        match[1].decode() != session_id
        for match in re.finditer(rb'/api/sessions/([^/"\s]+)/media/[a-f0-9]{64}', data)
    )
