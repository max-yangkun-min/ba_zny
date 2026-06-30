"""Upload helpers for Agent Board project creation."""

from __future__ import annotations

import shutil
from pathlib import Path

from fastapi import UploadFile
from starlette.datastructures import UploadFile as StarletteUploadFile

from ._session_file_helpers import (
    _deduplicate_filename,
    _is_within,
    _normalize_upload_relative_path,
)

PROJECT_UPLOAD_SESSION_DIR = Path("项目资料")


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
