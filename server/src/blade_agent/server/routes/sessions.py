"""Session routes: CRUD + checkpoints + rewind + file read."""

from __future__ import annotations

import io
import json
import re as _re
import mimetypes
import os
import shutil
import stat
import tempfile
import urllib.parse
import zipfile
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from starlette.responses import StreamingResponse
from pydantic import BaseModel, model_validator
from starlette.background import BackgroundTask

from dataclasses import asdict

from blade_agent.host.orchestrator.chat_compaction import ManualCompactionConflictError
from blade_agent.host.sessions import SessionInfo, TemplateId
from blade_agent.host.orchestrator.replay import ReplayModeError, validate_replay_source
from blade_agent.host.solutions import Solution, SolutionNotFound
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_current_auth,
    get_current_user_id,
    get_current_user_id_with_query_token,
    get_engine,
    get_vibe_coding_store,
)
from blade_agent.server.routes._session_file_helpers import (
    _build_copy_path,
    _deduplicate_filename,
    _normalize_upload_relative_path,
    _path_exists,
    _resolve_sandbox_path,
    _to_sandbox_path,
    _validate_new_name,
)
from blade_agent.services.license import check_license, is_license_check_enabled

router = APIRouter(prefix="/api/sessions", tags=["sessions"])

MAX_UPLOAD_FILE_SIZE = 100 * 1024 * 1024
EXCEL_EXTENSIONS = {".xlsx", ".xls", ".xlsm", ".xlsb"}
PPTX_EXTENSIONS = {".pptx", ".ppt", ".pptm"}
EXCEL_MIME_TYPES = {
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-excel",
    "application/vnd.ms-excel.sheet.macroEnabled.12",
    "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
}
PRESENTATION_EXTENSIONS = {".ppt", ".pptx", ".pptm"}
PRESENTATION_MIME_TYPES = {
    "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
    "application/vnd.ms-powerpoint.presentation.macroenabled.12",
}
MAX_DOWNLOAD_DIR_FILES = 10_000
MAX_DOWNLOAD_DIR_SIZE = 512 * 1024 * 1024
DIRECTORY_OPEN_FLAGS = os.O_RDONLY
if hasattr(os, "O_DIRECTORY"):
    DIRECTORY_OPEN_FLAGS |= os.O_DIRECTORY
if hasattr(os, "O_NOFOLLOW"):
    DIRECTORY_OPEN_FLAGS |= os.O_NOFOLLOW
HIDDEN_WORKSPACE_DIR_NAMES = {"__pycache__"}
HIDDEN_WORKSPACE_FILE_SUFFIXES = {".pyc", ".pyo"}


def _solution_to_manifest_subset(solution: Solution) -> dict[str, str | None]:
    return {
        "id": solution.id,
        "name": solution.name,
        "version": solution.version,
        "description": solution.description,
        "layout_type": solution.layout_type,
        "initial_message": solution.initial_message,
    }


def _session_solution_subset(engine, session: SessionInfo) -> dict[str, str | None] | None:
    solution_id = getattr(session, "solution_id", None)
    if not solution_id:
        return None
    solution_registry = getattr(
        engine,
        "solution_registry",
        getattr(engine, "_solution_registry", None),
    )
    if solution_registry is None:
        raise HTTPException(500, "Solution registry is not available")
    try:
        return _solution_to_manifest_subset(solution_registry.get(solution_id))
    except SolutionNotFound as exc:
        raise HTTPException(422, str(exc)) from exc


def _session_to_dict(
    session: SessionInfo, viewer_user_id: str | None = None
) -> dict[str, Any]:
    is_owner = viewer_user_id is None or session.user_id == viewer_user_id
    d = {
        "id": session.id,
        "intent": session.intent,
        "status": session.status.value,
        "created_at": session.created_at,
        "updated_at": session.updated_at,
        "plan_summary": session.plan_summary,
        "user_id": session.user_id if is_owner else None,
        "solution_id": getattr(session, "solution_id", None),
        "template_id": session.template_id,
        "shared": session.shared,
        # v2：列表视图里轻量字段就够了，snapshot 只在 session detail 里附加
        "primary_skill_id": getattr(session, "primary_skill_id", None),
        # ship-attack v2：用户手动新建 session 首次触发 skill 时写入（见
        # engine.set_bound_skill）。历史 session / 非 ship-attack session 为 null。
        "bound_skill_id": getattr(session, "bound_skill_id", None),
        "replay_state": getattr(session, "replay_state", None),
    }
    if viewer_user_id is not None:
        d["viewer_role"] = "owner" if is_owner else "viewer"
    return d


def _safe_unlink_file(path: Path) -> None:
    """Safely remove a file that may have been partially written."""
    try:
        if path.exists() or path.is_symlink():
            path.unlink()
    except Exception:
        return


def _should_hide_workspace_entry(path: Path) -> bool:
    if path.name.startswith("."):
        return True
    if path.name in HIDDEN_WORKSPACE_DIR_NAMES:
        return True
    return path.is_file() and path.suffix.lower() in HIDDEN_WORKSPACE_FILE_SUFFIXES


def _require_session_sandbox(session_id: str, user_id: str) -> Path:
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    engine.session_manager.assert_modern_layout(session_id)
    return engine.session_manager.user_workspace(session_id).resolve()


def _delete_tree_entry(parent_fd: int, name: str) -> None:
    for _attempt in range(3):
        try:
            entry_stat = os.lstat(name, dir_fd=parent_fd)
        except FileNotFoundError:
            return

        if stat.S_ISDIR(entry_stat.st_mode):
            try:
                child_fd = os.open(name, DIRECTORY_OPEN_FLAGS, dir_fd=parent_fd)
            except FileNotFoundError:
                return
            except OSError:
                continue
            try:
                for child_name in os.listdir(child_fd):
                    _delete_tree_entry(child_fd, child_name)
            finally:
                os.close(child_fd)
            try:
                os.rmdir(name, dir_fd=parent_fd)
                return
            except FileNotFoundError:
                return
            except OSError:
                continue

        try:
            os.unlink(name, dir_fd=parent_fd)
            return
        except FileNotFoundError:
            return
        except IsADirectoryError:
            continue
        except OSError:
            continue

    raise HTTPException(409, f"Failed to delete path: {name}")


def _safe_delete_tree(path: Path) -> None:
    try:
        root_fd = os.open(path, DIRECTORY_OPEN_FLAGS)
    except FileNotFoundError as exc:
        raise HTTPException(404, "File not found") from exc
    except NotADirectoryError as exc:
        raise HTTPException(400, "File is not a directory") from exc
    try:
        for child_name in os.listdir(root_fd):
            _delete_tree_entry(root_fd, child_name)
    finally:
        os.close(root_fd)
    path.rmdir()


def _collect_directory_files(root: Path) -> list[tuple[Path, Path]]:
    files: list[tuple[Path, Path]] = []
    pending: list[tuple[Path, Path]] = [(root, Path())]
    total_files = 0
    total_size = 0

    while pending:
        current_dir, relative_dir = pending.pop()
        try:
            with os.scandir(current_dir) as iterator:
                entries = sorted(iterator, key=lambda entry: entry.name)
        except OSError as exc:
            raise HTTPException(500, "Failed to scan directory") from exc

        for entry in entries:
            relative_path = relative_dir / entry.name
            if entry.is_symlink():
                raise HTTPException(400, "Symbolic links are not supported")
            if entry.is_dir(follow_symlinks=False):
                pending.append((Path(entry.path), relative_path))
                continue
            if not entry.is_file(follow_symlinks=False):
                raise HTTPException(400, "Unsupported file type")

            try:
                entry_stat = entry.stat(follow_symlinks=False)
            except OSError as exc:
                raise HTTPException(500, "Failed to read file metadata") from exc

            total_files += 1
            total_size += entry_stat.st_size
            if total_files > MAX_DOWNLOAD_DIR_FILES or total_size > MAX_DOWNLOAD_DIR_SIZE:
                raise HTTPException(413, "Directory is too large to download")

            files.append((Path(entry.path), relative_path))

    return files


def _safe_copy_tree(source: Path, target: Path) -> None:
    target.mkdir(parents=True, exist_ok=False)
    try:
        with os.scandir(source) as iterator:
            entries = sorted(iterator, key=lambda entry: entry.name)
    except OSError as exc:
        _safe_delete_tree(target)
        raise HTTPException(500, "Failed to scan directory") from exc

    try:
        for entry in entries:
            source_path = Path(entry.path)
            target_path = target / entry.name
            if entry.is_symlink():
                raise HTTPException(400, "Symbolic links are not supported")
            if entry.is_dir(follow_symlinks=False):
                _safe_copy_tree(source_path, target_path)
                continue
            if not entry.is_file(follow_symlinks=False):
                raise HTTPException(400, "Unsupported file type")
            shutil.copy2(source_path, target_path)
    except HTTPException:
        _safe_delete_tree(target)
        raise
    except Exception as exc:
        _safe_delete_tree(target)
        raise HTTPException(500, "Failed to copy file") from exc


class CreateSessionRequest(BaseModel):
    intent: str = ""
    solution_id: str | None = None
    template_id: TemplateId | None = None
    primary_skill_id: str | None = None

    @model_validator(mode="after")
    def validate_top_level_ids(self) -> CreateSessionRequest:
        if self.solution_id and self.template_id:
            raise ValueError("solution_id and template_id are mutually exclusive")
        if self.solution_id and self.primary_skill_id:
            raise ValueError("solution_id and primary_skill_id are mutually exclusive")
        return self


class RewindRequest(BaseModel):
    checkpoint_id: str


class CheckoutRequest(BaseModel):
    checkpoint_id: str
    position: Literal["before", "turn_end"] = "before"


class BgTaskOutputRequest(BaseModel):
    tail: int = 100


class RenameFileRequest(BaseModel):
    new_name: str


class UpdateSessionRequest(BaseModel):
    intent: str | None = None


class CreateReplaySessionRequest(BaseModel):
    speed: Literal[1, 2, 5] = 5


class UpdateReplaySessionRequest(BaseModel):
    speed: Literal[1, 2, 5] | None = None
    status: Literal["autonomous"] | None = None


def _get_session_or_404(engine, session_id: str):
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    return session


def _get_owned_session(engine, session_id: str, user_id: str):
    session = _get_session_or_404(engine, session_id)
    if getattr(session, "user_id", None) != user_id:
        raise HTTPException(403, "Access denied")
    return session


def _get_readable_session(engine, session_id: str, user_id: str):
    session = _get_session_or_404(engine, session_id)
    if session.user_id == user_id or session.shared:
        return session
    raise HTTPException(403, "Access denied")


def _get_session_turns(engine, session_id: str):
    return engine.get_messages(session_id)


class SharingRequest(BaseModel):
    shared: bool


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
        "items": [_session_to_dict(session, user_id) for session in sessions],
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
    try:
        solution_id = body.solution_id
        template_id = body.template_id
        create_kwargs = {
            "user_id": user_id,
            "solution_id": solution_id,
            "primary_skill_id": body.primary_skill_id,
        }
        if template_id is not None:
            create_kwargs["template_id"] = template_id
        session_id = engine.create_session(body.intent, **create_kwargs)
    except SolutionNotFound as exc:
        raise HTTPException(422, str(exc)) from exc
    except ValueError as exc:
        # engine 抛 ValueError 主要场景：primary_skill_id 不在 registry
        raise HTTPException(422, str(exc)) from exc
    return {"session_id": session_id}


@router.get("/{session_id}")
def get_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = _get_readable_session(engine, session_id, user_id)
    detail = _session_to_dict(session, user_id)
    detail["solution"] = _session_solution_subset(engine, session)
    # v2：单个 session detail 带上主 skill 快照，供 ship-attack 页面渲染骨架使用
    detail["primary_skill_snapshot"] = engine.session_manager.read_primary_skill_snapshot(
        session_id,
    )
    return detail


@router.patch("/{session_id}")
def update_session(
    session_id: str,
    body: UpdateSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    if body.intent is not None:
        engine.session_manager.update_intent(session_id, body.intent.strip())
    session = _get_session_or_404(engine, session_id)
    return _session_to_dict(session, user_id)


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
    _get_readable_session(engine, session_id, user_id)
    return _get_session_turns(engine, session_id)


@router.post("/{session_id}/replay")
def create_replay_session(
    session_id: str,
    body: CreateReplaySessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        replay_session_id = engine.create_replay_session(
            session_id,
            user_id=user_id,
            speed=body.speed,
        )
    except ReplayModeError as exc:
        raise HTTPException(422, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(404, str(exc)) from exc
    return {"session_id": replay_session_id}


@router.patch("/{session_id}/replay")
def update_replay_session(
    session_id: str,
    body: UpdateReplaySessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        replay_state = engine.update_replay_session(
            session_id,
            speed=body.speed,
            status=body.status,
        )
    except ValueError as exc:
        raise HTTPException(404, str(exc)) from exc
    if replay_state is None:
        raise HTTPException(404, "Replay mode is not enabled for this session")
    return {"replay_state": replay_state}


@router.get("/{session_id}/replay/preview")
def get_replay_preview(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = _get_readable_session(engine, session_id, user_id)
    try:
        validate_replay_source(engine.session_manager, session_id)
    except ReplayModeError as exc:
        return {
            "session_id": session_id,
            "intent": session.intent,
            "supported": False,
            "reason": str(exc),
        }
    except Exception:
        return {
            "session_id": session_id,
            "intent": session.intent,
            "supported": True,
            "reason": None,
        }
    return {
        "session_id": session_id,
        "intent": session.intent,
        "supported": True,
        "reason": None,
    }

@router.get("/{session_id}/context-stats")
def get_session_context_stats(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    return engine.get_context_stats(session_id)
@router.get("/{session_id}/checkpoints")
def list_checkpoints(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return engine.list_checkpoints(session_id)

@router.get("/{session_id}/history")
def get_session_history(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    return engine.list_history(session_id)

@router.post("/{session_id}/rewind")
async def rewind(session_id: str, body: RewindRequest, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return await engine.rewind(session_id, body.checkpoint_id)

@router.post("/{session_id}/compact")
async def compact_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        return await engine.run_manual_compaction(session_id)
    except ManualCompactionConflictError as exc:
        raise HTTPException(exc.status_code, str(exc)) from exc

@router.post("/{session_id}/checkout")
async def checkout(session_id: str, body: CheckoutRequest, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        return await engine.checkout(session_id, body.checkpoint_id, body.position)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

@router.post("/{session_id}/switch-branch")
async def switch_branch(session_id: str, body: RewindRequest, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        return await engine.switch_branch(session_id, body.checkpoint_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

@router.get("/{session_id}/tasks")
def get_tasks(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    return engine.get_tasks(session_id)


@router.patch("/{session_id}/sharing")
def update_sharing(
    session_id: str,
    body: SharingRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    engine.update_session_shared(session_id, body.shared)
    return {"shared": body.shared}


@router.get("/{session_id}/background-tasks")
def list_background_tasks(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return engine.list_background_tasks(session_id)


@router.get("/{session_id}/skill-stats")
def get_skill_stats(
    session_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, auth.user_id)
    token = auth.token if auth.auth_type == "casdoor" else None
    return engine.get_skill_stats(session_id, registry_token=token)


@router.get("/{session_id}/skills")
def list_session_skills(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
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
    sandbox = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(sandbox, dir_path)
    if not resolved.exists() or not resolved.is_dir():
        return []
    entries = []
    for child in sorted(resolved.iterdir()):
        if _should_hide_workspace_entry(child):
            continue
        entries.append(
            {
                "name": child.name,
                "path": _to_sandbox_path(sandbox, child),
                "is_dir": child.is_dir() and not child.is_symlink(),
            }
        )
    return entries


@router.post("/{session_id}/upload/{dir_path:path}")
async def upload_files(
    session_id: str,
    dir_path: str,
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
        if not isinstance(parsed_paths, list) or any(
            not isinstance(path, str) for path in parsed_paths
        ):
            raise HTTPException(400, "Invalid paths payload")
        if len(parsed_paths) != len(files):
            raise HTTPException(400, "Paths count does not match files count")
        upload_paths = parsed_paths

    sandbox = _require_session_sandbox(session_id, user_id)
    target_dir = _resolve_sandbox_path(sandbox, dir_path, follow_leaf=False)
    if target_dir.is_symlink():
        raise HTTPException(400, "Symbolic links are not supported")

    if target_dir.exists() and not target_dir.is_dir():
        raise HTTPException(400, "Upload path is not a directory")

    # Create target directory if it does not exist
    target_dir.mkdir(parents=True, exist_ok=True)

    uploaded: list[str] = []
    failed: list[str] = []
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
            sandbox,
            str(Path(dir_path) / target_relative_path),
            follow_leaf=False,
        )
        target_name_for_response = target_name
        if target_file.is_symlink():
            failed.append(target_name)
            await upload.close()
            continue
        if _path_exists(target_file):
            target_file = _deduplicate_filename(target_file.parent, target_file.name).resolve()
            target_name_for_response = _to_sandbox_path(target_dir, target_file)
        # Prevent symlink escape outside sandbox
        try:
            target_file.relative_to(sandbox)
        except ValueError:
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
        # Validate tmp_file resolves within sandbox
        try:
            tmp_file.resolve().relative_to(sandbox)
        except ValueError:
            failed.append(target_name)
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
                    failed.append(target_name)
                    while await upload.read(1024 * 1024):
                        pass
                else:
                    tmp_file.replace(target_file)
                    uploaded.append(target_name_for_response)
        except Exception:
            _safe_unlink_file(tmp_file)
            failed.append(target_name)
        finally:
            await upload.close()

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
    sandbox = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(sandbox, file_path, follow_leaf=False)
    _reject_sandbox_root_operation(resolved, sandbox)
    if not _path_exists(resolved):
        raise HTTPException(404, "File not found")
    if resolved.is_symlink() or not resolved.is_dir():
        resolved.unlink()
        return {"deleted": True}
    _safe_delete_tree(resolved)
    return {"deleted": True}


def _reject_symlink_path(path: Path) -> None:
    if path.is_symlink():
        raise HTTPException(400, "Symbolic links are not supported")


def _reject_sandbox_root_operation(path: Path, sandbox: Path) -> None:
    if path == sandbox:
        raise HTTPException(400, "cannot operate on sandbox root")


@router.post("/{session_id}/files/{file_path:path}/rename")
def rename_file(
    session_id: str,
    file_path: str,
    body: RenameFileRequest,
    user_id: str = Depends(get_current_user_id),
):
    sandbox = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(sandbox, file_path, follow_leaf=False)
    _reject_sandbox_root_operation(resolved, sandbox)
    if not _path_exists(resolved):
        raise HTTPException(404, "File not found")
    _reject_symlink_path(resolved)

    new_name = _validate_new_name(body.new_name)
    target = _resolve_sandbox_path(
        sandbox,
        _to_sandbox_path(sandbox, resolved.with_name(new_name)),
        follow_leaf=False,
    )
    if _path_exists(target):
        raise HTTPException(409, "Target already exists")

    resolved.rename(target)
    return {"path": _to_sandbox_path(sandbox, target)}


@router.post("/{session_id}/files/{file_path:path}/copy")
def copy_file(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id),
):
    sandbox = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(sandbox, file_path, follow_leaf=False)
    _reject_sandbox_root_operation(resolved, sandbox)
    if not _path_exists(resolved):
        raise HTTPException(404, "File not found")
    _reject_symlink_path(resolved)

    target = _build_copy_path(resolved)
    if resolved.is_dir():
        _safe_copy_tree(resolved, target)
    else:
        shutil.copy2(resolved, target, follow_symlinks=False)
    return {"path": _to_sandbox_path(sandbox, target)}


@router.get("/{session_id}/download-dir/{dir_path:path}")
def download_dir(
    session_id: str,
    dir_path: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Download a directory as a zip archive."""
    sandbox = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(sandbox, dir_path, follow_leaf=False)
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


_EXPORT_IGNORED_DIRS = {"node_modules", ".venv", "__pycache__"}


@router.get("/{session_id}/export")
def export_session(
    session_id: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """将 session 根目录打包为 zip 导出（与 vibe-coding export 同层级）。"""
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    session_root = engine.get_session_sandbox(session_id).parent

    root_name = session_id
    session_info = engine.get_session(session_id)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for file_path in sorted(session_root.rglob("*")):
            rel = file_path.relative_to(session_root)
            if _EXPORT_IGNORED_DIRS.intersection(rel.parts):
                continue
            if file_path.is_file():
                zf.write(file_path, f"{root_name}/{rel}")

        # Write session metadata (template_id, vibe_coding_config, etc.)
        metadata: dict[str, Any] = {}
        if session_info:
            metadata["template_id"] = session_info.template_id
        if session_info and session_info.template_id == TemplateId.VIBE_CODING:
            vibe_config = get_vibe_coding_store().get(session_id)
            if vibe_config:
                cfg = asdict(vibe_config)
                cfg.pop("session_id", None)
                metadata["vibe_coding_config"] = cfg
        zf.writestr(
            f"{root_name}/session_metadata.json",
            json.dumps(metadata, ensure_ascii=False, indent=2),
        )

    buf.seek(0)
    raw_name = (session_info.intent if session_info else None) or session_id
    safe_name = raw_name.encode("ascii", "replace").decode("ascii") + ".zip"
    utf8_name = urllib.parse.quote(raw_name + ".zip")
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={
            "Content-Disposition": (
                f'attachment; filename="{safe_name}"; '
                f"filename*=UTF-8''{utf8_name}"
            ),
        },
    )


def _zip_strip_prefix(zf: zipfile.ZipFile) -> str:
    """计算 zip 顶层唯一目录前缀，用于剥离。"""
    all_names = zf.namelist()
    top_dirs = {Path(n).parts[0] for n in all_names if len(Path(n).parts) > 1}
    if len(top_dirs) == 1:
        return top_dirs.pop() + "/"
    return ""


def _zip_rel(name: str, prefix: str) -> str:
    rel = name[len(prefix):] if prefix and name.startswith(prefix) else name
    return rel.replace("\\", "/")


def _resolve_import_target(session_root: Path, rel: str) -> Path:
    """Resolve zip member target path and block traversal outside session root."""
    normalized_rel = rel.replace("\\", "/")
    rel_path = Path(normalized_rel)
    if rel_path.is_absolute():
        raise HTTPException(400, "zip 包含非法路径")

    session_root_resolved = session_root.resolve()
    target = (session_root_resolved / rel_path).resolve()
    try:
        target.relative_to(session_root_resolved)
    except ValueError as exc:
        raise HTTPException(400, "zip 包含非法路径") from exc
    return target


def _extract_user_messages_from_zip(zf: zipfile.ZipFile, prefix: str) -> list[str]:
    """从 zip 中的 session.jsonl 提取用户消息摘要。"""
    jsonl_content: str | None = None
    for name in zf.namelist():
        rel = _zip_rel(name, prefix)
        if rel.endswith(".blade/history/session.jsonl"):
            jsonl_content = zf.read(name).decode("utf-8", errors="replace")
            break
    if jsonl_content is None:
        return []

    messages: list[str] = []
    for line in jsonl_content.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if entry.get("kind") != "message":
            continue
        msg = entry.get("message", {})
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        content = msg.get("content", "")
        if isinstance(content, str):
            text = content.strip()
        elif isinstance(content, list):
            text = "".join(
                p.get("text", "") for p in content
                if isinstance(p, dict) and p.get("type") == "text"
            ).strip()
        else:
            text = ""
        if text:
            messages.append(text[:200] + ("..." if len(text) > 200 else ""))
    return messages


_SKILL_FRONTMATTER_RE = _re.compile(
    r"^---\s*\n(.*?)\n---", _re.DOTALL
)


def _extract_skills_from_zip(zf: zipfile.ZipFile, prefix: str) -> list[dict[str, str]]:
    """从 zip 中 workspace/.agent/skills/**/SKILL.md 提取技能列表。"""
    skills: list[dict[str, str]] = []
    seen_paths: set[str] = set()
    for name in zf.namelist():
        rel = _zip_rel(name, prefix)
        if not rel.endswith("SKILL.md"):
            continue
        # 必须在 workspace/.agent/skills/ 下
        if "workspace/.agent/skills/" not in rel:
            continue
        if rel in seen_paths:
            continue
        seen_paths.add(rel)
        try:
            raw = zf.read(name).decode("utf-8", errors="replace")
        except Exception:
            continue
        # 解析 frontmatter
        m = _SKILL_FRONTMATTER_RE.match(raw)
        if not m:
            continue
        fm = m.group(1)
        skill_name = ""
        skill_desc = ""
        for fm_line in fm.splitlines():
            if fm_line.startswith("name:"):
                skill_name = fm_line[5:].strip()
            elif fm_line.startswith("description:"):
                skill_desc = fm_line[12:].strip()
        if skill_name:
            # 技能路径：去掉 workspace/.agent/skills/ 前缀和 /SKILL.md 后缀
            idx = rel.find("workspace/.agent/skills/")
            skill_path = rel[idx + len("workspace/.agent/skills/"):].rsplit("/SKILL.md", 1)[0] if idx >= 0 else ""
            skills.append({
                "name": skill_name,
                "description": skill_desc[:200] if skill_desc else "",
                "path": skill_path,
            })
    return skills


def _extract_scenario_from_zip(zf: zipfile.ZipFile, prefix: str) -> dict[str, Any] | None:
    """从 zip 中 workspace/.agent/scenario/config.json 提取场景信息。"""
    for name in zf.namelist():
        rel = _zip_rel(name, prefix)
        if rel.endswith("workspace/.agent/scenario/config.json"):
            try:
                raw = zf.read(name).decode("utf-8", errors="replace")
                return json.loads(raw)
            except Exception:
                return None
    return None


@router.post("/preview-import")
def preview_import(
    file: UploadFile = File(...),
    user_id: str = Depends(get_current_user_id),
):
    """解析 zip 中的对话历史、技能、场景，返回摘要信息供用户预览后再确认导入。"""
    content = file.file.read()
    try:
        zf = zipfile.ZipFile(io.BytesIO(content))
    except zipfile.BadZipFile as exc:
        raise HTTPException(400, f"无效的 zip 文件: {exc}") from exc

    try:
        prefix = _zip_strip_prefix(zf)
        user_messages = _extract_user_messages_from_zip(zf, prefix)
        skills = _extract_skills_from_zip(zf, prefix)
        scenario = _extract_scenario_from_zip(zf, prefix)
    finally:
        zf.close()

    return {
        "user_messages": user_messages,
        "turn_count": len(user_messages),
        "skills": skills,
        "scenario": scenario,
    }


@router.post("/import")
def import_session(
    file: UploadFile = File(...),
    name: str = Form(""),
    user_id: str = Depends(get_current_user_id),
):
    """从导出的 zip 创建新 session。"""
    if is_license_check_enabled():
        result = check_license()
        if not result["validate"]:
            raise HTTPException(500, "License无效  " + result.get("message", ""))

    content = file.file.read()
    try:
        zf = zipfile.ZipFile(io.BytesIO(content))
    except zipfile.BadZipFile as exc:
        raise HTTPException(400, f"无效的 zip 文件: {exc}") from exc

    engine = get_engine()

    # Read metadata from zip before extracting files
    all_names = zf.namelist()
    top_dirs = {Path(n).parts[0] for n in all_names if len(Path(n).parts) > 1}
    strip_prefix = ""
    if len(top_dirs) == 1:
        strip_prefix = list(top_dirs)[0] + "/"

    metadata: dict[str, Any] = {}
    metadata_path = f"{strip_prefix}session_metadata.json"
    if metadata_path in all_names:
        try:
            metadata = json.loads(zf.read(metadata_path).decode("utf-8"))
        except Exception:
            pass

    template_id = metadata.get("template_id")
    session_id = engine.create_session(
        name or "",
        user_id=user_id,
        template_id=template_id or TemplateId.DEFAULT,
    )

    session_root = engine.get_session_sandbox(session_id).parent.resolve()
    session_root.mkdir(parents=True, exist_ok=True)

    try:
        for member in all_names:
            rel = member[len(strip_prefix):] if strip_prefix and member.startswith(strip_prefix) else member
            rel = rel.replace("\\", "/")
            if not rel or rel.endswith("/"):
                continue
            # Skip metadata file — already consumed above
            if rel == "session_metadata.json":
                continue
            if _EXPORT_IGNORED_DIRS.intersection(Path(rel).parts):
                continue
            target = _resolve_import_target(session_root, rel)
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(member) as src, open(target, "wb") as dst:
                shutil.copyfileobj(src, dst)
    except Exception as exc:
        raise HTTPException(500, f"解压失败: {exc}") from exc
    finally:
        zf.close()

    # Restore vibe_coding_config if present
    vibe_cfg = metadata.get("vibe_coding_config")
    if template_id == TemplateId.VIBE_CODING and isinstance(vibe_cfg, dict):
        try:
            get_vibe_coding_store().create(
                session_id=session_id,
                name=vibe_cfg.get("name", ""),
                coding_template=vibe_cfg.get("coding_template", ""),
                test_port=None,
                deploy_port=vibe_cfg.get("deploy_port"),
                deploy_version=vibe_cfg.get("deploy_version"),
                max_version=vibe_cfg.get("max_version"),
                test_service=vibe_cfg.get("test_service"),
                deploy_service=vibe_cfg.get("deploy_service"),
            )
        except Exception:
            pass

    return {"session_id": session_id}


@router.get("/{session_id}/files/{file_path:path}")
def read_file(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Read a file from a session's sandbox directory."""
    sandbox = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(sandbox, file_path)
    if not resolved.exists() or resolved.is_dir():
        raise HTTPException(404, "File not found")
    # Serve binary files (images, PDF, Excel, PPT) as FileResponse
    mime, _ = mimetypes.guess_type(str(resolved))
    ext = resolved.suffix.lower()
    if (
        mime
        and (
            mime.startswith("image/")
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
    sandbox = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(sandbox, file_path)

    # Create parent directories if needed
    resolved.parent.mkdir(parents=True, exist_ok=True)

    content = body.get("content", "")
    try:
        resolved.write_text(content, encoding="utf-8")
        return {"success": True}
    except Exception as e:
        raise HTTPException(500, f"Failed to write file: {e}") from e
