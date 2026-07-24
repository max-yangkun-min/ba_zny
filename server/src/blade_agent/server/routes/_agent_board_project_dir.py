"""Project directory creation and rollback helpers."""

from __future__ import annotations

import shutil
from pathlib import Path


def rollback_project_directory(path: Path, *, created: bool) -> None:
    """Remove only a directory created by the failed request."""
    if created:
        shutil.rmtree(path, ignore_errors=True)
