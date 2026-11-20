"""Upload helpers for Agent Board project creation."""

from __future__ import annotations

import asyncio
from pathlib import Path, PurePosixPath, PureWindowsPath

from fastapi import HTTPException
from fastapi import UploadFile
from starlette.datastructures import UploadFile as StarletteUploadFile

from ._session_file_helpers import (
    _deduplicate_filename,
    _is_within,
    _normalize_upload_relative_path,
)

MAX_PROJECT_UPLOAD_FILES = 10_000
MAX_PROJECT_UPLOAD_FILE_SIZE = 1000 * 1024 * 1024
PROJECT_UPLOAD_FORM_MAX_FILES = MAX_PROJECT_UPLOAD_FILES + 1000
RESERVED_PROJECT_ROOTS = {".git", "项目资料"}
PROJECT_RUNTIME_IGNORED_NAMES = frozenset({".blade", ".agents", ".pb", "pb_data"})


def validate_project_content_path(path: str) -> None:
    for path_type in (PurePosixPath, PureWindowsPath):
        parsed = path_type(path)
        if parsed.is_absolute() or ".." in parsed.parts:
            raise HTTPException(400, "导入内容不能跳出项目文件夹")
    parts = path.replace("\\", "/").split("/")
    for part in parts:
        if part.casefold() in PROJECT_RUNTIME_IGNORED_NAMES:
            raise HTTPException(400, f"导入内容不能包含平台保留目录：{part}")
    root_name = parts[0]
    if root_name in RESERVED_PROJECT_ROOTS:
        raise HTTPException(400, f"导入内容不能包含平台保留目录：{root_name}")


def _format_size(bytes_count: int) -> str:
    if bytes_count < 1024:
        return f"{bytes_count} B"
    if bytes_count < 1024 * 1024:
        return f"{bytes_count / 1024:.1f} KB"
    return f"{bytes_count / (1024 * 1024):.1f} MB"


def validate_project_uploads(files: list[UploadFile | StarletteUploadFile]) -> None:
    if len(files) > MAX_PROJECT_UPLOAD_FILES:
        raise HTTPException(
            413,
            f"上传文件过多：最多 {MAX_PROJECT_UPLOAD_FILES} 个，当前 {len(files)} 个",
        )

    for upload in files:
        validate_project_content_path(upload.filename or "")
        size = getattr(upload, "size", None)
        if size is None:
            continue
        if size > MAX_PROJECT_UPLOAD_FILE_SIZE:
            filename = upload.filename or "未命名文件"
            raise HTTPException(
                413,
                f"文件 {filename} 超过 500 MB 限制，当前 {_format_size(size)}",
            )


async def write_project_uploads(
    project_root: Path, files: list[UploadFile | StarletteUploadFile]
) -> list[str]:
    """Persist project-creation uploads without blocking the event loop."""
    return await asyncio.to_thread(write_project_uploads_sync, project_root, files)


def write_project_uploads_sync(
    project_root: Path, files: list[UploadFile | StarletteUploadFile]
) -> list[str]:
    """Read upload streams and write files in the same worker."""
    project_root = project_root.resolve()
    uploaded: list[str] = []
    for upload in files:
        raw_name = upload.filename or ""
        normalized = _normalize_upload_relative_path(raw_name)
        if normalized is None:
            upload.file.close()
            continue
        display_path, relative_path = normalized
        validate_project_content_path(display_path)
        target = (project_root / relative_path).resolve()
        if not _is_within(target, project_root):
            upload.file.close()
            continue
        if target.exists() or target.is_symlink():
            target = _deduplicate_filename(target.parent, target.name).resolve()
            if not _is_within(target, project_root):
                upload.file.close()
                continue
            display_path = target.relative_to(project_root).as_posix()
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(upload.file.read())
            uploaded.append(display_path)
        finally:
            upload.file.close()
    return uploaded
