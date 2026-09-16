"""Delete shared workspace files without following replaceable directory links."""

import os
from pathlib import Path
import shutil
import stat


def remove_group_workspace(path: Path, *, keep_root: bool) -> bool:
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        parent_fd = os.open(path.parent, flags)
    except FileNotFoundError:
        return False
    try:
        if not keep_root:
            try:
                shutil.rmtree(path.name, dir_fd=parent_fd)
            except FileNotFoundError:
                return False
            return True
        try:
            root_fd = os.open(path.name, flags, dir_fd=parent_fd)
        except FileNotFoundError:
            return False
        try:
            # Keep an open handle: a rename or symlink swap cannot redirect IO.
            for name in os.listdir(root_fd):
                try:
                    mode = os.stat(name, dir_fd=root_fd, follow_symlinks=False).st_mode
                    if stat.S_ISDIR(mode):
                        shutil.rmtree(name, dir_fd=root_fd)
                    else:
                        os.unlink(name, dir_fd=root_fd)
                except FileNotFoundError:
                    continue
        finally:
            os.close(root_fd)
        return True
    finally:
        os.close(parent_fd)
