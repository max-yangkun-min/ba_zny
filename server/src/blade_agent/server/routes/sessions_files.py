"""Session routes: file/directory operations (list, upload, rename, copy, share, export, import)."""

from __future__ import annotations

import json
import logging
import mimetypes
import shutil
import tempfile
import zipfile
from pathlib import Path

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from pydantic import BaseModel
from starlette.background import BackgroundTask

from blade_agent.host.file_tags import read_file_tags, set_file_tags
from blade_agent.server.deps import (
    get_current_user_id, get_current_user_id_with_query_token,
    get_engine, get_software_factory_store,
)
from blade_agent.server.routes._session_file_helpers import (
    _build_copy_path,
    _deduplicate_filename,
    _is_within,
    _normalize_upload_relative_path,
    _path_exists,
    _resolve_sandbox_path,
    _to_sandbox_path,
    _validate_new_name,
)
from blade_agent.server.routes._session_import_export import (
    build_session_export_response,
    import_session_archive,
    preview_session_import,
)
from blade_agent.server.routes._session_office_preview import (
    can_convert_to_pdf,
    convert_to_pdf_in_sandbox,
    get_cached_pdf,
)
from blade_agent.server.routes.sessions_helpers import (
    EXCEL_EXTENSIONS,
    EXCEL_MIME_TYPES,
    MAX_UPLOAD_FILE_SIZE,
    MEDIA_MIME_BY_EXTENSION,
    PRESENTATION_EXTENSIONS,
    PRESENTATION_MIME_TYPES,
    USER_UPLOAD_FILE_TAG,
    _collect_directory_files,
    _get_readable_session,
    _reject_sandbox_root_operation,
    _reject_symlink_path,
    _require_session_sandbox,
    _safe_copy_tree,
    _safe_delete_tree,
    _safe_unlink_file,
    _share_copy_tree,
    _should_hide_workspace_entry,
    _sync_skill_resource_index,
)

router = APIRouter(prefix="/api/sessions", tags=["sessions"])
log = logging.getLogger(__name__)


class RenameFileRequest(BaseModel):
    new_name: str


class ShareFileRequest(BaseModel):
    source_path: str
    link_name: str = ""
    share_folder: str = ""


@router.get("/{session_id}/ls")
@router.get("/{session_id}/ls/")
@router.get("/{session_id}/ls/{dir_path:path}")
def list_dir(
    session_id: str,
    dir_path: str = ".",
    user_id: str = Depends(get_current_user_id),
):
    """List files in a directory under a session's sandbox."""
    ctx = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(ctx.sandbox, dir_path, user_home=ctx.user_home)
    if not resolved.exists() or not resolved.is_dir():
        return []
    prefer_user_home = dir_path == "/root" or dir_path.startswith("/root/")
    entries = []
    for child in resolved.iterdir():
        if _should_hide_workspace_entry(child):
            continue
        try:
            stat_result = child.lstat()
        except OSError:
            continue
        created_at = getattr(stat_result, "st_birthtime", None)
        if created_at is None:
            created_at = stat_result.st_mtime
        entries.append(
            {
                "name": child.name,
                "path": _to_sandbox_path(
                    ctx.sandbox,
                    child,
                    user_home=ctx.user_home,
                    prefer_user_home=prefer_user_home,
                ),
                "is_dir": child.is_dir() and not child.is_symlink(),
                "created_at": created_at,
                "tags": [] if child.is_dir() else read_file_tags(child),
            }
        )
    entries.sort(key=lambda entry: entry["created_at"])
    return entries


async def _write_upload_to_target(
    upload: UploadFile,
    target_file: Path,
    *,
    max_size: int = MAX_UPLOAD_FILE_SIZE,
) -> bool:
    """Write an UploadFile through a temp file.

    Returns True when the upload exceeded max_size. The temp file is closed
    before replace(), which is required on Windows.
    """
    tmp_file = target_file.with_suffix(target_file.suffix + ".tmp")
    size = 0
    too_large = False
    try:
        with tmp_file.open("wb") as fp:
            while True:
                chunk = await upload.read(1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > max_size:
                    too_large = True
                    break
                fp.write(chunk)

        if too_large:
            _safe_unlink_file(tmp_file)
            while await upload.read(1024 * 1024):
                pass
            return True

        tmp_file.replace(target_file)
        return False
    except Exception:
        _safe_unlink_file(tmp_file)
        raise


@router.post("/{session_id}/upload")
@router.post("/{session_id}/upload/")
@router.post("/{session_id}/upload/{dir_path:path}")
async def upload_files(
    session_id: str,
    dir_path: str = ".",
    files: list[UploadFile] | None = File(default=None),
    paths: str | None = Form(default=None),
    user_id: str = Depends(get_current_user_id_with_query_token),
):  # type: ignore[return]
    """Upload files to a directory under a session's sandbox."""
    if not files:
        raise HTTPException(400, "No files uploaded")

    upload_paths: list[str] | None = None
    if paths is not None:
        try:
            parsed_paths = json.loads(paths)
        except json.JSONDecodeError as exc:
            raise HTTPException(400, "Invalid paths payload") from exc
        if not isinstance(parsed_paths, list) or any(not isinstance(path, str) for path in parsed_paths):
            raise HTTPException(400, "Invalid paths payload")
        if len(parsed_paths) != len(files):
            raise HTTPException(400, "Paths count does not match files count")
        upload_paths = parsed_paths

    ctx = _require_session_sandbox(session_id, user_id)
    target_dir = _resolve_sandbox_path(ctx.sandbox, dir_path, follow_leaf=False, user_home=ctx.user_home)
    if target_dir.is_symlink():
        raise HTTPException(400, "Symbolic links are not supported")

    if target_dir.exists() and not target_dir.is_dir():
        raise HTTPException(400, "Upload path is not a directory")

    # Create target directory if it does not exist
    target_dir.mkdir(parents=True, exist_ok=True)

    uploaded: list[str] = []
    failed: list[str] = []
    synced_targets: list[Path] = []
    has_oversized_file = False

    for index, upload in enumerate(files):
        filename = upload.filename or ""
        raw_relative_path = upload_paths[index] if upload_paths is not None else None
        target_relative_path: Path
        target_name: str

        if raw_relative_path:
            normalized = _normalize_upload_relative_path(raw_relative_path)
            if normalized is None:
                failed.append(raw_relative_path)
                await upload.close()
                continue
            target_name, target_relative_path = normalized
        else:
            filename = Path(filename).name
            if not filename or filename in {".", ".."}:
                failed.append("unknown")
                await upload.close()
                continue
            target_name = filename
            target_relative_path = Path(filename)

        if not target_name:
            failed.append("unknown")
            await upload.close()
            continue

        target_file = _resolve_sandbox_path(
            ctx.sandbox,
            str(Path(dir_path) / target_relative_path),
            follow_leaf=False,
            user_home=ctx.user_home,
        )
        target_name_for_response = target_name
        if target_file.is_symlink():
            failed.append(target_name)
            await upload.close()
            continue
        if _path_exists(target_file):
            target_file = _deduplicate_filename(target_file.parent, target_file.name).resolve()
            target_name_for_response = _to_sandbox_path(
                ctx.sandbox,
                target_file,
                user_home=ctx.user_home,
                prefer_user_home=_is_within(target_dir.resolve(), ctx.user_home.resolve())
                if ctx.user_home is not None
                else False,
            )
        allowed_upload_roots = [ctx.sandbox.resolve()]
        if ctx.user_home is not None:
            allowed_upload_roots.append(ctx.user_home.resolve())
        if not any(_is_within(target_file.resolve(), root) for root in allowed_upload_roots):
            failed.append(target_name)
            await upload.close()
            continue
        try:
            target_file.parent.mkdir(parents=True, exist_ok=True)
        except Exception:
            failed.append(target_name)
            await upload.close()
            continue
        # Write to a temp file first to avoid destroying existing files on failure
        tmp_file = target_file.with_suffix(target_file.suffix + ".tmp")
        # Remove any pre-existing symlink at tmp path to prevent sandbox escape
        if tmp_file.is_symlink():
            tmp_file.unlink()
        # Validate tmp_file resolves within an allowed file root.
        if not any(_is_within(tmp_file.resolve(), root) for root in allowed_upload_roots):
            failed.append(target_name)
            await upload.close()
            continue
        try:
            too_large = await _write_upload_to_target(upload, target_file)
            if too_large:
                has_oversized_file = True
                failed.append(target_name)
            else:
                set_file_tags(target_file, [USER_UPLOAD_FILE_TAG])
                uploaded.append(target_name_for_response)
                synced_targets.append(target_file)
        except Exception:
            log.warning(
                "failed to upload file %s to session %s",
                target_name,
                session_id,
                exc_info=True,
            )
            _safe_unlink_file(tmp_file)
            failed.append(target_name)
        finally:
            await upload.close()

    if synced_targets:
        _sync_skill_resource_index(ctx.sandbox, *synced_targets)

    if has_oversized_file:
        return JSONResponse(
            status_code=413,
            content={"uploaded": uploaded, "failed": failed},
        )

    return {"uploaded": uploaded, "failed": failed}


@router.delete("/{session_id}/files/{file_path:path}")
def delete_file_or_dir(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id),
):
    ctx = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(ctx.sandbox, file_path, follow_leaf=False, user_home=ctx.user_home)
    _reject_sandbox_root_operation(resolved, ctx.sandbox, user_home=ctx.user_home)
    if not _path_exists(resolved):
        raise HTTPException(404, "File not found")
    if resolved.is_symlink() or not resolved.is_dir():
        resolved.unlink()
        _sync_skill_resource_index(ctx.sandbox, resolved)
        return {"deleted": True}
    _safe_delete_tree(resolved)
    _sync_skill_resource_index(ctx.sandbox, resolved)
    return {"deleted": True}



@router.post("/{session_id}/files/{file_path:path}/rename")
def rename_file(
    session_id: str,
    file_path: str,
    body: RenameFileRequest,
    user_id: str = Depends(get_current_user_id),
):
    ctx = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(ctx.sandbox, file_path, follow_leaf=False, user_home=ctx.user_home)
    _reject_sandbox_root_operation(resolved, ctx.sandbox, user_home=ctx.user_home)
    if not _path_exists(resolved):
        raise HTTPException(404, "File not found")
    _reject_symlink_path(resolved)

    new_name = _validate_new_name(body.new_name)
    target = _resolve_sandbox_path(
        ctx.sandbox,
        _to_sandbox_path(ctx.sandbox, resolved.with_name(new_name), user_home=ctx.user_home),
        follow_leaf=False,
        user_home=ctx.user_home,
    )
    if _path_exists(target):
        raise HTTPException(409, "Target already exists")

    resolved.rename(target)
    _sync_skill_resource_index(ctx.sandbox, resolved, target)
    return {"path": _to_sandbox_path(ctx.sandbox, target, user_home=ctx.user_home)}


@router.post("/{session_id}/files/{file_path:path}/copy")
def copy_file(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id),
):
    ctx = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(ctx.sandbox, file_path, follow_leaf=False, user_home=ctx.user_home)
    _reject_sandbox_root_operation(resolved, ctx.sandbox, user_home=ctx.user_home)
    if not _path_exists(resolved):
        raise HTTPException(404, "File not found")
    _reject_symlink_path(resolved)

    target = _build_copy_path(resolved)
    if resolved.is_dir():
        _safe_copy_tree(resolved, target)
    else:
        shutil.copy2(resolved, target, follow_symlinks=False)
    _sync_skill_resource_index(ctx.sandbox, target)
    return {"path": _to_sandbox_path(ctx.sandbox, target, user_home=ctx.user_home)}



@router.post("/{session_id}/share-file")
def share_file(
    session_id: str,
    body: ShareFileRequest,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Share a file or directory into .share by copying content."""
    source_path = body.source_path.strip()
    if not source_path:
        raise HTTPException(400, "source_path is required")
    if source_path in {".share", "."} or source_path.startswith(".share/"):
        raise HTTPException(400, "source_path cannot be inside .share")

    ctx = _require_session_sandbox(session_id, user_id)
    source = _resolve_sandbox_path(ctx.sandbox, source_path, user_home=ctx.user_home)
    if not source.exists():
        raise HTTPException(404, "Source not found")
    _reject_symlink_path(source)

    share_dir = _resolve_sandbox_path(ctx.sandbox, ".share", follow_leaf=False, user_home=ctx.user_home)
    if _path_exists(share_dir) and not share_dir.is_dir():
        raise HTTPException(400, ".share exists and is not a directory")
    share_dir.mkdir(parents=True, exist_ok=True)
    target_dir = share_dir
    share_folder = body.share_folder.strip()
    if share_folder:
        normalized = _normalize_upload_relative_path(share_folder)
        if normalized is None:
            raise HTTPException(400, "Invalid share folder")
        _, relative_folder = normalized
        target_dir = _resolve_sandbox_path(
            ctx.sandbox,
            str(Path(".share") / relative_folder),
            follow_leaf=False,
            user_home=ctx.user_home,
        )
        if _path_exists(target_dir) and not target_dir.is_dir():
            raise HTTPException(400, "share folder path is not a directory")
        target_dir.mkdir(parents=True, exist_ok=True)

    link_name = body.link_name.strip() or source.name
    if link_name:
        link_name = _validate_new_name(link_name)
    target_link = target_dir / link_name

    try:
        if source.is_dir():
            if target_link.exists():
                shutil.rmtree(target_link)
            _share_copy_tree(source, target_link)
        else:
            shutil.copy2(source, target_link, follow_symlinks=False)
    except OSError as exc:
        raise HTTPException(500, f"Failed to copy shared content: {exc}") from exc

    sf_store = get_software_factory_store()
    sf_store.mark_first_output_by_session(session_id)

    # 将共享内容同步到 factory .share
    software_id = sf_store.find_software_id_by_session(session_id)
    if software_id is not None:
        factory_share = sf_store.ensure_factory_share_dir(software_id)
        rel = target_link.relative_to(share_dir)
        factory_target = factory_share / rel
        if source.is_dir():
            if factory_target.exists():
                shutil.rmtree(factory_target)
            _share_copy_tree(target_link, factory_target)
        else:
            factory_target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(target_link, factory_target, follow_symlinks=False)

    return {
        "path": _to_sandbox_path(ctx.sandbox, target_link, user_home=ctx.user_home),
        "target": _to_sandbox_path(ctx.sandbox, source, user_home=ctx.user_home),
    }


@router.get("/{session_id}/download-dir/{dir_path:path}")
def download_dir(
    session_id: str,
    dir_path: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Download a directory as a zip archive."""
    ctx = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(ctx.sandbox, dir_path, follow_leaf=False, user_home=ctx.user_home)
    if not _path_exists(resolved) or not resolved.is_dir():
        raise HTTPException(404, "Directory not found")
    _reject_symlink_path(resolved)

    archive_entries = _collect_directory_files(resolved)
    tmp_zip = tempfile.NamedTemporaryFile(
        prefix="blade-agent-session-",
        suffix=".zip",
        delete=False,
    )
    tmp_zip_path = Path(tmp_zip.name)
    tmp_zip.close()

    try:
        with zipfile.ZipFile(tmp_zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
            for source_path, relative_path in archive_entries:
                zf.write(source_path, relative_path.as_posix())
    except Exception:
        _safe_unlink_file(tmp_zip_path)
        raise

    return FileResponse(
        tmp_zip_path,
        media_type="application/zip",
        filename=f"{resolved.name}.zip",
        background=BackgroundTask(_safe_unlink_file, tmp_zip_path),
    )


@router.get("/{session_id}/export")
def export_session(
    session_id: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """将 session 根目录打包为 zip 导出（与 vibe-coding export 同层级）。"""
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    return build_session_export_response(engine, session_id)


@router.post("/preview-import")
def preview_import(
    file: UploadFile = File(...),
    user_id: str = Depends(get_current_user_id),
):
    """解析 zip 中的对话历史、技能、场景，返回摘要信息供用户预览后再确认导入。"""
    return preview_session_import(file)


@router.post("/import")
def import_session(
    file: UploadFile = File(...),
    name: str = Form(""),
    solution_id: str | None = Form(None),
    user_id: str = Depends(get_current_user_id),
):
    """从导出的 zip 创建新 session。"""
    engine = get_engine()
    return import_session_archive(engine, file, name, user_id, solution_id=solution_id)



@router.get("/{session_id}/files/{file_path:path}")
def read_file(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Read a file from a session's sandbox directory."""
    ctx = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(ctx.sandbox, file_path, user_home=ctx.user_home)
    if not resolved.exists() or resolved.is_dir():
        raise HTTPException(404, "File not found")
    # 会话产物常被覆盖重写（同一路径生成新内容）。FileResponse 只带 ETag/Last-Modified、
    # 不带 Cache-Control，浏览器会走启发式缓存返回旧文件，导致预览陈旧（如 PPTX 预览页数
    # 与下载不一致）。统一加 no-cache：仍可缓存但每次必须带条件请求校验，未变返回 304、
    # 已变返回新内容，既消除陈旧又不浪费带宽。
    no_cache = {"Cache-Control": "no-cache"}
    # Serve binary files (images, PDF, Excel, PPT, video, audio) as FileResponse.
    # FileResponse 支持 HTTP Range，视频/音频可被浏览器流式拉取；否则会落到下面的
    # read_text 分支，把整个文件读进内存（30MB 视频会卡死前端预览）。
    mime, _ = mimetypes.guess_type(str(resolved))
    ext = resolved.suffix.lower()
    if not mime and ext in MEDIA_MIME_BY_EXTENSION:
        mime = MEDIA_MIME_BY_EXTENSION[ext]
    if (
        mime
        and (
            mime.startswith("image/")
            or mime.startswith("video/")
            or mime.startswith("audio/")
            or mime == "application/pdf"
            or mime in EXCEL_MIME_TYPES
            or mime in PRESENTATION_MIME_TYPES
        )
    ) or ext in EXCEL_EXTENSIONS or ext in PRESENTATION_EXTENSIONS:
        if not mime:
            fallback_mime = {
                ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                ".xls": "application/vnd.ms-excel",
                ".xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12",
                ".xlsb": "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
                ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                ".ppt": "application/vnd.ms-powerpoint",
                ".pptm": "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
            }.get(ext, "application/octet-stream")
            return FileResponse(resolved, media_type=fallback_mime, headers=no_cache)
        return FileResponse(resolved, media_type=mime, headers=no_cache)
    try:
        content = resolved.read_text(encoding="utf-8")
    except (UnicodeDecodeError, ValueError):
        return FileResponse(resolved, media_type=mime or "application/octet-stream", headers=no_cache)
    return PlainTextResponse(content, headers=no_cache)


@router.get("/{session_id}/serve/{file_path:path}")
def serve_workspace_file(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Serve a workspace file with its native MIME type for iframe preview.

    Unlike ``read_file`` (which returns text/* as plain text), this endpoint
    preserves the original content type so that HTML pages render correctly
    inside an ``<iframe src=...>``.  Relative links between sibling files
    resolve naturally because the URL path mirrors the workspace tree.
    """
    ctx = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(ctx.sandbox, file_path, user_home=ctx.user_home)
    if not resolved.exists() or resolved.is_dir():
        raise HTTPException(404, "File not found")
    mime, _ = mimetypes.guess_type(str(resolved))
    if not mime:
        ext = resolved.suffix.lower()
        mime = MEDIA_MIME_BY_EXTENSION.get(ext, "application/octet-stream")
    return FileResponse(resolved, media_type=mime)


@router.get("/{session_id}/preview-pdf/{file_path:path}")
async def preview_as_pdf(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """将 Office 文件（Visio 等）在沙盒内用 soffice 转为 PDF，供前端 PdfPreview 渲染。

    转换结果按源文件 mtime+size 缓存，避免重复转换。
    需要沙盒镜像内安装 LibreOffice。
    """
    ctx = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(ctx.sandbox, file_path, user_home=ctx.user_home)
    if not resolved.exists() or resolved.is_dir():
        raise HTTPException(404, "File not found")
    if not can_convert_to_pdf(resolved):
        raise HTTPException(422, "此文件格式不支持转换预览")
    workspace = ctx.sandbox.resolve()

    # 优先返回缓存
    cached = get_cached_pdf(resolved, workspace)
    if cached is not None:
        return FileResponse(cached, media_type="application/pdf", headers={"Cache-Control": "no-cache"})

    # 委托沙盒容器内的 soffice 转换
    engine = get_engine()
    runtime = engine._execution_runtime  # noqa: SLF001
    session_runtime = getattr(runtime, "runtime_for_session", None)
    if session_runtime is None:
        raise HTTPException(501, "当前部署不支持沙盒文件转换")
    local_runtime = session_runtime(session_id)
    pdf_path = await convert_to_pdf_in_sandbox(resolved, workspace, local_runtime.sandbox)
    return FileResponse(pdf_path, media_type="application/pdf", headers={"Cache-Control": "no-cache"})


@router.put("/{session_id}/files/{file_path:path}")
def write_file(
    session_id: str,
    file_path: str,
    body: dict,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Write content to a file in a session's sandbox directory."""
    ctx = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(ctx.sandbox, file_path, user_home=ctx.user_home)

    # Create parent directories if needed
    resolved.parent.mkdir(parents=True, exist_ok=True)

    content = body.get("content", "")
    try:
        resolved.write_text(content, encoding="utf-8")
    except Exception as e:
        raise HTTPException(500, f"Failed to write file: {e}") from e
    _sync_skill_resource_index(ctx.sandbox, resolved)
    return {"success": True}
