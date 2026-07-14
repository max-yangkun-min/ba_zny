"""Project directory creation and rollback helpers."""

from __future__ import annotations

import shutil
from collections.abc import Callable
from pathlib import Path

from fastapi import HTTPException


def prepare_project_directory(
    create_mode: str,
    dir_path: str,
    user_home: Path,
    resolve_dir_path: Callable[[str, Path], Path],
) -> tuple[Path, bool]:
    """Return the resolved directory and whether this request created it."""
    resolved = resolve_dir_path(dir_path, user_home)
    if create_mode == "blank":
        if resolved.exists():
            raise HTTPException(409, f"目录已存在: {dir_path}")
        resolved.mkdir(parents=True, exist_ok=False)
        return resolved, True
    if create_mode == "local":
        if not resolved.exists() or not resolved.is_dir():
            raise HTTPException(404, f"目录不存在: {dir_path}")
        return resolved, False
    if create_mode == "gitea":
        created = not resolved.exists()
        resolved.mkdir(parents=True, exist_ok=True)
        return resolved, created
    raise HTTPException(400, f"不支持的创建模式: {create_mode}")


def rollback_project_directory(path: Path, *, created: bool) -> None:
    """Remove only a directory created by the failed request."""
    if created:
        shutil.rmtree(path, ignore_errors=True)
