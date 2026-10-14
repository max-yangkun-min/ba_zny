"""Remove personal files without crossing mounts or following symlinks."""

from __future__ import annotations

import os
from pathlib import Path
import re
import stat
import sys


def _mount_points() -> set[Path]:
    if sys.platform != "linux":
        return set()
    # st_dev / ismount cannot detect bind mounts on the same filesystem.
    # Failure to read the mount table must abort before deleting any files.
    lines = Path("/proc/self/mountinfo").read_text().splitlines()
    mounts = set()
    for line in lines:
        fields = line.split()
        if len(fields) < 7 or "-" not in fields[6:]:
            raise OSError("Cannot read workspace mount boundaries")
        path = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields[4])
        mounts.add(Path(path))
    return mounts


def purge_workspace(root: Path) -> bool:
    """Clear a home, retaining mounts and the directories containing them.

    Return False only when the home is absent. A retained home still counts
    as a successful purge: its personal files have been removed.
    """
    # Resolve parent aliases, but never follow a symlink used as the home.
    root = root.parent.resolve() / root.name
    if os.name == "nt":
        return _purge_windows_workspace(root)
    try:
        fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return False
    try:
        mounts = _mount_points()
        root_device = os.fstat(fd).st_dev

        def clear(directory: Path, directory_fd: int) -> bool:
            retained = directory in mounts or directory.is_mount()
            with os.scandir(directory_fd) as entries:
                for entry in entries:
                    path = directory / entry.name
                    if path in mounts:
                        retained = True
                        continue
                    info = entry.stat(follow_symlinks=False)
                    if not stat.S_ISDIR(info.st_mode):
                        os.unlink(entry.name, dir_fd=directory_fd)
                        continue
                    if info.st_dev != root_device or path.is_mount():
                        retained = True
                        continue
                    child_fd = os.open(
                        entry.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                        dir_fd=directory_fd,
                    )
                    try:
                        keep = clear(path, child_fd)
                    finally:
                        os.close(child_fd)
                    if keep:
                        retained = True
                    else:
                        os.rmdir(entry.name, dir_fd=directory_fd)
            return retained

        keep_root = clear(root, fd)
    finally:
        os.close(fd)
    if not keep_root:
        root.rmdir()
    return True


def _purge_windows_workspace(root: Path) -> bool:
    # Windows has neither directory fds nor O_NOFOLLOW. Junctions and other
    # reparse directories may point at shared resources: retain them entirely.
    try:
        info = root.lstat()
    except FileNotFoundError:
        return False
    if root.is_symlink() or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise OSError("Workspace home must not be a link or reparse point")

    def clear(directory: Path) -> bool:
        retained = directory.is_mount()
        with os.scandir(directory) as entries:
            for entry in entries:
                path = directory / entry.name
                info = entry.stat(follow_symlinks=False)
                if entry.is_symlink():
                    path.unlink()
                elif getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                    retained = True
                elif entry.is_dir(follow_symlinks=False):
                    if path.is_mount() or clear(path):
                        retained = True
                    else:
                        path.rmdir()
                else:
                    path.unlink()
        return retained

    if not clear(root):
        root.rmdir()
    return True
