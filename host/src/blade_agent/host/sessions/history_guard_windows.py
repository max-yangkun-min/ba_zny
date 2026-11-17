"""Windows sidecar locking with no-follow directory handles."""

from __future__ import annotations

import os
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import Iterator


def _open_history_lock(path: Path, *, existing_file: bool = False):
    """Pin no-reparse parents before opening a lock or an existing asset."""
    import ntsecuritycon
    import pywintypes
    import win32con
    import win32file
    import winerror

    directory_flags = (
        win32file.FILE_FLAG_OPEN_REPARSE_POINT | win32con.FILE_FLAG_BACKUP_SEMANTICS
    )

    def open_directory(directory: Path):
        # Deny write/delete sharing while opening descendants: a checked parent
        # must not be renamed or changed into a junction before the leaf opens.
        return win32file.CreateFile(
            str(directory), ntsecuritycon.FILE_READ_ATTRIBUTES, win32con.FILE_SHARE_READ,
            None, win32con.OPEN_EXISTING, directory_flags, None,
        )

    with ExitStack() as parents:
        for directory in reversed((path.parent, *path.parent.parents)):
            try:
                handle = open_directory(directory)
            except pywintypes.error as exc:
                if existing_file:
                    raise
                if exc.winerror not in (winerror.ERROR_FILE_NOT_FOUND, winerror.ERROR_PATH_NOT_FOUND):
                    raise
                try:
                    win32file.CreateDirectory(str(directory), None)
                except pywintypes.error as mkdir_error:
                    if mkdir_error.winerror != winerror.ERROR_ALREADY_EXISTS:
                        raise
                handle = open_directory(directory)
            parents.callback(handle.Close)
            attributes = win32file.GetFileInformationByHandle(handle)[0]
            if attributes & win32con.FILE_ATTRIBUTE_REPARSE_POINT:
                raise ValueError("History lock path cannot contain a reparse point")
            if not attributes & win32con.FILE_ATTRIBUTE_DIRECTORY:
                raise ValueError("History lock parent must be a directory")

        handle = win32file.CreateFile(
            str(path if existing_file else path.with_name(f".{path.name}.lock")),
            win32con.GENERIC_READ if existing_file else win32con.GENERIC_READ | win32con.GENERIC_WRITE,
            win32con.FILE_SHARE_READ | win32con.FILE_SHARE_WRITE | win32con.FILE_SHARE_DELETE,
            None, win32con.OPEN_EXISTING if existing_file else win32con.OPEN_ALWAYS,
            win32file.FILE_FLAG_OPEN_REPARSE_POINT, None,
        )
        try:
            attributes = win32file.GetFileInformationByHandle(handle)[0]
            if attributes & (win32con.FILE_ATTRIBUTE_REPARSE_POINT | win32con.FILE_ATTRIBUTE_DIRECTORY):
                raise ValueError("History lock must be a regular file without reparse points")
            if win32file.GetFileType(handle) != win32file.FILE_TYPE_DISK:
                raise ValueError("History lock must be a regular file")
            return handle
        except BaseException:
            handle.Close()
            raise


def read_history_file(path: Path) -> bytes:
    """Read a bounded existing asset through the same no-reparse boundary."""
    import win32file

    handle = _open_history_lock(path, existing_file=True)
    try:
        remaining = win32file.GetFileSize(handle)
        chunks = []
        while remaining:
            _, data = win32file.ReadFile(handle, min(remaining, 1 << 20))
            if not data:
                raise OSError("History asset changed while reading")
            chunks.append(data)
            remaining -= len(data)
        return b"".join(chunks)
    finally:
        handle.Close()


@contextmanager
def try_history_guard(path: Path) -> Iterator[bool]:
    import pywintypes
    import win32con
    import win32file
    import winerror

    handle = _open_history_lock(Path(os.path.abspath(path)))
    overlap = pywintypes.OVERLAPPED()
    try:
        try:
            # pywin32 takes length low/high; it supplies Win32's reserved=0.
            win32file.LockFileEx(
                handle, win32con.LOCKFILE_EXCLUSIVE_LOCK | win32con.LOCKFILE_FAIL_IMMEDIATELY,
                1, 0, overlap,
            )
        except pywintypes.error as exc:
            if exc.winerror != winerror.ERROR_LOCK_VIOLATION:
                raise
            yield False
            return
        try:
            yield True
        finally:
            win32file.UnlockFileEx(handle, 1, 0, overlap)
    finally:
        handle.Close()
