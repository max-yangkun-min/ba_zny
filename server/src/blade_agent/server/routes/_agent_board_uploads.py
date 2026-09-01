"""Upload helpers for Agent Board project creation."""

from __future__ import annotations

import shutil
from pathlib import Path, PurePosixPath, PureWindowsPath

from fastapi import HTTPException
from fastapi import UploadFile
from starlette.datastructures import UploadFile as StarletteUploadFile

from ._session_file_helpers import (
    _deduplicate_filename,
    _is_within,
    _normalize_upload_relative_path,
)

PROJECT_UPLOAD_SESSION_DIR = Path("项目资料")
MAX_PROJECT_UPLOAD_FILES = 10_000
MAX_PROJECT_UPLOAD_FILE_SIZE = 1000 * 1024 * 1024
# 表单解析上限要高于业务上限，留给同一请求里的其他字段，
# 否则超限时会被 Starlette 直接拒掉，拿不到我们自己的中文提示。
PROJECT_UPLOAD_FORM_MAX_FILES = MAX_PROJECT_UPLOAD_FILES + 1000
RESERVED_PROJECT_ROOTS = {".agents", ".git", "项目资料"}


def validate_project_content_path(path: str) -> None:
    for path_type in (PurePosixPath, PureWindowsPath):
        parsed = path_type(path)
        if parsed.is_absolute() or ".." in parsed.parts:
            raise HTTPException(400, "导入内容不能跳出项目文件夹")
    root_name = path.replace("\\", "/").split("/", 1)[0]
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
    """Persist project-creation uploads and return project-relative paths."""
    project_root = project_root.resolve()
    uploaded: list[str] = []
    for upload in files:
        raw_name = upload.filename or ""
        normalized = _normalize_upload_relative_path(raw_name)
        if normalized is None:
            await upload.close()
            continue
        display_path, relative_path = normalized
        validate_project_content_path(display_path)
        target = (project_root / relative_path).resolve()
        if not _is_within(target, project_root):
            await upload.close()
            continue
        if target.exists() or target.is_symlink():
            target = _deduplicate_filename(target.parent, target.name).resolve()
            if not _is_within(target, project_root):
                await upload.close()
                continue
            display_path = target.relative_to(project_root).as_posix()
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(await upload.read())
            uploaded.append(display_path)
        finally:
            await upload.close()
    return uploaded


def copy_project_uploads_to_session(
    project_root: Path, session_workspace: Path, uploaded_files: list[str]
) -> list[str]:
    """Mirror initial project uploads into the bootstrap session workspace."""
    project_root = project_root.resolve()
    session_workspace = session_workspace.resolve()
    session_workspace.mkdir(parents=True, exist_ok=True)
    copied: list[str] = []
    for uploaded_file in uploaded_files:
        normalized = _normalize_upload_relative_path(uploaded_file)
        if normalized is None:
            continue
        _display_path, relative_path = normalized
        source = (project_root / relative_path).resolve()
        session_relative_path = PROJECT_UPLOAD_SESSION_DIR / relative_path
        target = (session_workspace / session_relative_path).resolve()
        if (
            not source.is_file()
            or not _is_within(source, project_root)
            or not _is_within(target, session_workspace)
        ):
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        copied.append(session_relative_path.as_posix())
    return copied
