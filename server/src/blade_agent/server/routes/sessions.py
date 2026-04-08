"""Session routes: CRUD + checkpoints + rewind + file read."""

from __future__ import annotations

import mimetypes
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from pydantic import BaseModel

from blade_agent.host.sessions import SessionInfo, TemplateId
from blade_agent.server.deps import (
    get_current_user_id,
    get_current_user_id_with_query_token,
    get_engine,
)
from blade_agent.services.license import check_license, is_license_check_enabled

router = APIRouter(prefix="/api/sessions", tags=["sessions"])

MAX_UPLOAD_FILE_SIZE = 100 * 1024 * 1024
EXCEL_EXTENSIONS = {".xlsx", ".xls", ".xlsm", ".xlsb"}
EXCEL_MIME_TYPES = {
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-excel",
    "application/vnd.ms-excel.sheet.macroEnabled.12",
    "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
}


def _session_to_dict(session: SessionInfo) -> dict[str, Any]:
    return {
        "id": session.id,
        "intent": session.intent,
        "status": session.status.value,
        "created_at": session.created_at,
        "updated_at": session.updated_at,
        "plan_summary": session.plan_summary,
        "user_id": session.user_id,
        "template_id": session.template_id,
    }


def _safe_unlink_file(path: Path) -> None:
    """Safely remove a file that may have been partially written."""
    try:
        if path.is_file():
            path.unlink()
    except Exception:
        return


class CreateSessionRequest(BaseModel):
    intent: str = ""
    template_id: TemplateId | None = None


class RewindRequest(BaseModel):
    checkpoint_id: str


class CheckoutRequest(BaseModel):
    checkpoint_id: str
    position: Literal["before", "turn_end"] = "before"


class BgTaskOutputRequest(BaseModel):
    tail: int = 100


def _get_owned_session(engine, session_id: str, user_id: str):
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    session_user_id = getattr(session, "user_id", None)
    if session_user_id != user_id:
        raise HTTPException(403, "Access denied")
    return session


@router.get("")
def list_sessions(
    template_id_prefix: str | None = None,
    limit: int = Query(20, ge=1),
    offset: int = Query(0, ge=0),
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    total = engine.count_sessions(
        user_id=user_id,
        template_id_prefix=template_id_prefix or None,
    )
    sessions = engine.list_sessions(
        user_id=user_id,
        template_id_prefix=template_id_prefix or None,
        limit=limit,
        offset=offset,
    )
    return {
        "items": [_session_to_dict(session) for session in sessions],
        "total": total,
        "limit": limit,
        "offset": offset,
    }


@router.post("")
def create_session(
    body: CreateSessionRequest, user_id: str = Depends(get_current_user_id)
):
    # Check license if enabled
    if is_license_check_enabled():
        result = check_license()
        if not result["validate"]:
            raise HTTPException(500, "License无效  " + result.get("message", ""))

    engine = get_engine()
    session_id = engine.create_session(
        body.intent,
        user_id=user_id,
        template_id=body.template_id or TemplateId.DEFAULT,
    )
    return {"session_id": session_id}


@router.get("/{session_id}")
def get_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = _get_owned_session(engine, session_id, user_id)
    return _session_to_dict(session)


@router.delete("/{session_id}")
async def delete_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    return {"deleted": await engine.delete_session_async(session_id)}


@router.get("/{session_id}/messages")
def get_session_messages(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return engine.get_messages(session_id)


@router.get("/{session_id}/checkpoints")
def list_checkpoints(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return engine.list_checkpoints(session_id)


@router.post("/{session_id}/rewind")
async def rewind(
    session_id: str, body: RewindRequest, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return await engine.rewind(session_id, body.checkpoint_id)


@router.post("/{session_id}/checkout")
async def checkout(
    session_id: str, body: CheckoutRequest, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        return await engine.checkout(session_id, body.checkpoint_id, body.position)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/{session_id}/switch-branch")
async def switch_branch(
    session_id: str, body: RewindRequest, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        return await engine.switch_branch(session_id, body.checkpoint_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/{session_id}/tasks")
def get_tasks(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return engine.get_tasks(session_id)


@router.get("/{session_id}/background-tasks")
def list_background_tasks(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    return engine.list_background_tasks(session_id)


@router.get("/{session_id}/skill-stats")
def get_skill_stats(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    return engine.get_skill_stats(session_id)


@router.get("/{session_id}/skills")
def list_session_skills(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    return engine.list_session_skills(session_id)


@router.get("/{session_id}/background-tasks/{task_id}")
def get_background_task(
    session_id: str,
    task_id: str,
    tail: int = 100,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    task = engine.get_background_task_output(session_id, task_id, tail=tail)
    if not task:
        raise HTTPException(404, "Task not found")
    return task


@router.post("/{session_id}/background-tasks/{task_id}/stop")
async def stop_background_task(
    session_id: str,
    task_id: str,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    task = await engine.stop_background_task(session_id, task_id)
    if not task:
        raise HTTPException(404, "Task not found")
    return task


@router.get("/{session_id}/ls/{dir_path:path}")
def list_dir(
    session_id: str, dir_path: str, user_id: str = Depends(get_current_user_id)
):
    """List files in a directory under a session's sandbox."""
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    sandbox = engine.get_session_sandbox(session_id).resolve()
    resolved = (sandbox / dir_path).resolve()
    try:
        resolved.relative_to(sandbox)
    except ValueError:
        raise HTTPException(403, "Access denied")
    if not resolved.exists() or not resolved.is_dir():
        return []
    entries = []
    for child in sorted(resolved.iterdir()):
        if child.name.startswith("."):
            continue
        entries.append(
            {
                "name": child.name,
                "path": str(child.relative_to(sandbox)),
                "is_dir": child.is_dir(),
            }
        )
    return entries


@router.post("/{session_id}/upload/{dir_path:path}")
async def upload_files(
    session_id: str,
    dir_path: str,
    files: list[UploadFile] | None = File(default=None),
    user_id: str = Depends(get_current_user_id_with_query_token),
):  # type: ignore[return]
    """Upload files to a directory under a session's sandbox."""
    if not files:
        raise HTTPException(400, "No files uploaded")

    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")

    sandbox = engine.get_session_sandbox(session_id)
    target_dir = (sandbox / dir_path).resolve()
    # Prevent path traversal outside sandbox
    try:
        target_dir.relative_to(sandbox.resolve())
    except ValueError:
        raise HTTPException(403, "Access denied")

    if target_dir.exists() and not target_dir.is_dir():
        raise HTTPException(400, "Upload path is not a directory")

    # Create target directory if it does not exist
    target_dir.mkdir(parents=True, exist_ok=True)

    uploaded: list[str] = []
    failed: list[str] = []
    has_oversized_file = False

    for upload in files:
        filename = upload.filename or ""
        filename = Path(filename).name
        if not filename or filename in {".", ".."}:
            failed.append("unknown")
            await upload.close()
            continue

        target_file = (target_dir / filename).resolve()
        # Prevent symlink escape outside sandbox
        try:
            target_file.relative_to(sandbox.resolve())
        except ValueError:
            failed.append(filename)
            await upload.close()
            continue
        # Write to a temp file first to avoid destroying existing files on failure
        tmp_file = target_file.with_suffix(target_file.suffix + ".tmp")
        # Remove any pre-existing symlink at tmp path to prevent sandbox escape
        if tmp_file.is_symlink():
            tmp_file.unlink()
        # Validate tmp_file resolves within sandbox
        try:
            tmp_file.resolve().relative_to(sandbox.resolve())
        except ValueError:
            failed.append(filename)
            await upload.close()
            continue
        size = 0
        too_large = False
        try:
            with tmp_file.open("wb") as fp:
                while True:
                    chunk = await upload.read(1024 * 1024)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > MAX_UPLOAD_FILE_SIZE:
                        too_large = True
                        break
                    fp.write(chunk)

                if too_large:
                    has_oversized_file = True
                    _safe_unlink_file(tmp_file)
                    failed.append(filename)
                    while await upload.read(1024 * 1024):
                        pass
                else:
                    tmp_file.replace(target_file)
                    uploaded.append(filename)
        except Exception:
            _safe_unlink_file(tmp_file)
            failed.append(filename)
        finally:
            await upload.close()

    if has_oversized_file:
        return JSONResponse(
            status_code=413,
            content={"uploaded": uploaded, "failed": failed},
        )

    return {"uploaded": uploaded, "failed": failed}


@router.get("/{session_id}/files/{file_path:path}")
def read_file(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Read a file from a session's sandbox directory."""
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    sandbox = engine.get_session_sandbox(session_id)
    resolved = (sandbox / file_path).resolve()
    # Prevent path traversal outside sandbox
    try:
        resolved.relative_to(sandbox.resolve())
    except ValueError:
        raise HTTPException(403, "Access denied")
    if not resolved.exists() or resolved.is_dir():
        raise HTTPException(404, "File not found")
    # Serve binary files (images, PDF, Excel) as FileResponse
    mime, _ = mimetypes.guess_type(str(resolved))
    ext = resolved.suffix.lower()
    if (
        mime
        and (
            mime.startswith("image/")
            or mime == "application/pdf"
            or mime in EXCEL_MIME_TYPES
        )
    ) or ext in EXCEL_EXTENSIONS:
        if not mime:
            fallback_mime = {
                ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                ".xls": "application/vnd.ms-excel",
                ".xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12",
                ".xlsb": "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
            }.get(ext, "application/octet-stream")
            return FileResponse(resolved, media_type=fallback_mime)
        return FileResponse(resolved, media_type=mime)
    try:
        content = resolved.read_text(encoding="utf-8")
    except (UnicodeDecodeError, ValueError):
        return FileResponse(resolved, media_type=mime or "application/octet-stream")
    return PlainTextResponse(content)


@router.put("/{session_id}/files/{file_path:path}")
def write_file(
    session_id: str,
    file_path: str,
    body: dict,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Write content to a file in a session's sandbox directory."""
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    sandbox = engine.get_session_sandbox(session_id)
    resolved = (sandbox / file_path).resolve()
    # Prevent path traversal outside sandbox
    try:
        resolved.relative_to(sandbox.resolve())
    except ValueError:
        raise HTTPException(403, "Access denied")

    # Create parent directories if needed
    resolved.parent.mkdir(parents=True, exist_ok=True)

    content = body.get("content", "")
    try:
        resolved.write_text(content, encoding="utf-8")
        return {"success": True}
    except Exception as e:
        raise HTTPException(500, f"Failed to write file: {e}")
