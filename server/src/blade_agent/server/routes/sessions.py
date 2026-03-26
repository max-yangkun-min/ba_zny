"""Session routes: CRUD + checkpoints + rewind + file read."""

from __future__ import annotations

import mimetypes

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse, PlainTextResponse
from pydantic import BaseModel

from blade_agent.server.deps import (
    get_current_user_id,
    get_current_user_id_with_query_token,
    get_engine,
)
from blade_agent.services.license import check_license, is_license_check_enabled

router = APIRouter(prefix="/api/sessions", tags=["sessions"])


class CreateSessionRequest(BaseModel):
    intent: str = ""


class RewindRequest(BaseModel):
    checkpoint_id: str


class BgTaskOutputRequest(BaseModel):
    tail: int = 100


@router.get("")
def list_sessions(user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    sessions = engine.list_sessions(user_id=user_id)
    return [s.model_dump(mode="json") for s in sessions]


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
    session_id = engine.create_session(body.intent, user_id=user_id)
    return {"session_id": session_id}


@router.get("/{session_id}")
def get_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    return session.model_dump(mode="json")


@router.delete("/{session_id}")
async def delete_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    return {"deleted": await engine.delete_session(session_id)}


@router.get("/{session_id}/messages")
def get_session_messages(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    return engine.get_messages(session_id)


@router.get("/{session_id}/checkpoints")
def list_checkpoints(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    return engine.list_checkpoints(session_id)


@router.post("/{session_id}/rewind")
async def rewind(
    session_id: str, body: RewindRequest, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    return await engine.rewind(session_id, body.checkpoint_id)


@router.get("/{session_id}/tasks")
def get_tasks(session_id: str, user_id: str = Depends(get_current_user_id)):
    """Compatibility stub — TaskManager was removed, always returns []."""
    return []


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
    # Serve binary files (images, PDF) as FileResponse
    mime, _ = mimetypes.guess_type(str(resolved))
    if mime and (mime.startswith("image/") or mime == "application/pdf"):
        return FileResponse(resolved, media_type=mime)
    try:
        content = resolved.read_text(encoding="utf-8")
    except (UnicodeDecodeError, ValueError):
        return FileResponse(resolved, media_type=mime or "application/octet-stream")
    return PlainTextResponse(content)
