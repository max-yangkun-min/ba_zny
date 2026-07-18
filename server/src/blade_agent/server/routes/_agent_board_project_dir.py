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
    *,
    source_path: str = "",
) -> tuple[Path, bool]:
    """Create a managed project directory, optionally copying a local source."""
    resolved = resolve_dir_path(dir_path, user_home)
    if create_mode == "blank":
        if resolved.exists():
            raise HTTPException(409, f"目录已存在: {dir_path}")
        resolved.mkdir(parents=True, exist_ok=False)
        return resolved, True
    if create_mode == "local":
        if not source_path:
            raise HTTPException(400, "local 模式必须提供 source_path")
        source = resolve_dir_path(source_path, user_home)
        if not source.exists() or not source.is_dir():
            raise HTTPException(404, f"源目录不存在: {source_path}")
        if resolved.is_relative_to(source):
            raise HTTPException(
                400, "请选择具体的项目目录，不能导入项目管理目录或其上级目录"
            )
        internal_repo_root = resolved.parent / ".repos"
        if source.is_relative_to(internal_repo_root):
            raise HTTPException(400, "不能导入软件工厂的内部代码源目录")
        shutil.copytree(source, resolved)
        return resolved, True
    raise HTTPException(400, f"不支持的创建模式: {create_mode}")


def rollback_project_directory(path: Path, *, created: bool) -> None:
    """Remove only a directory created by the failed request."""
    if created:
        shutil.rmtree(path, ignore_errors=True)
