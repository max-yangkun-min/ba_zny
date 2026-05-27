"""Session routes: CRUD + checkpoints + rewind + file read."""

from __future__ import annotations

import json
import logging
import mimetypes
import os
import shutil
import stat
import tempfile
import zipfile
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from pydantic import BaseModel, model_validator
from starlette.background import BackgroundTask

from blade_agent.host.orchestrator.chat_compaction import ManualCompactionConflictError
from blade_agent.host.example_sessions import ensure_user_examples_imported
from blade_agent.host.sessions import SessionInfo, TemplateId
from blade_agent.host.orchestrator.replay import ReplayModeError, validate_replay_source
from blade_agent.host.solutions import Solution, SolutionNotFound
from blade_agent.host.file_tags import read_file_tags, set_file_tags
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_current_auth, get_current_user_id, get_current_user_id_with_query_token,
    get_engine, get_registry_pat_for_user, get_runtime_env_store,
    get_software_factory_store, get_user_db,
)
from blade_agent.server.model_options import validate_allowed_model
from blade_agent.server.routes._session_file_helpers import (
    _build_copy_path,
    _deduplicate_filename,
    _normalize_upload_relative_path,
    _path_exists,
    _resolve_sandbox_path,
    _to_sandbox_path,
    _validate_new_name,
)
from blade_agent.server.routes._session_import_export import (
    build_session_export_response,
    import_session_archive,
    import_session_zip,
    preview_session_import,
    _resolve_import_target as _session_import_target,
)
from blade_agent.services.license import check_license, is_license_check_enabled

router = APIRouter(prefix="/api/sessions", tags=["sessions"])

_resolve_import_target = _session_import_target

MAX_UPLOAD_FILE_SIZE = 1000 * 1024 * 1024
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
# 视频/音频按扩展名兜底：mimetypes 在不同系统对 .mkv/.flac 等格式识别不全，
# 这里显式映射，确保它们走 FileResponse（支持 HTTP Range 流式播放）而非被读进内存。
MEDIA_MIME_BY_EXTENSION = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".ogv": "video/ogg",
    ".mov": "video/quicktime",
    ".m4v": "video/x-m4v",
    ".mkv": "video/x-matroska",
    ".avi": "video/x-msvideo",
    ".wmv": "video/x-ms-wmv",
    ".flv": "video/x-flv",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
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
USER_UPLOAD_FILE_TAG = "用户上传"


def _solution_to_manifest_subset(solution: Solution, user_id: str, selected_biz_role_id: str | None = None) -> dict[str, Any]:
    all_roles = list(getattr(solution, "roles", ()))
    selected_role = next((role for role in all_roles if role.id == selected_biz_role_id), None)
    selected_initial_message = getattr(selected_role, "initial_message", None)
    roles = all_roles
    whitelist = get_user_db().get_biz_role_whitelist(user_id, solution.id)
    if whitelist is not None:
        allowed = set(whitelist)
        roles = [role for role in roles if role.id in allowed]
    return {
        "id": solution.id,
        "name": solution.name,
        "version": solution.version,
        "description": solution.description,
        "layout_type": getattr(selected_role, "layout_type", None) or solution.layout_type or "default",
        "initial_message": selected_initial_message if selected_initial_message is not None else solution.initial_message,
        "data": getattr(solution, "data", None),
        "roles": [
            {
                "id": role.id,
                "name": role.name,
                "description": role.description,
                "version": getattr(role, "version", ""),
                "layout_type": getattr(role, "layout_type", None) or solution.layout_type or "default",
                "initial_message": getattr(role, "initial_message", None)
                if getattr(role, "initial_message", None) is not None
                else solution.initial_message,
            }
            for role in roles
        ],
    }


def _session_solution_subset(engine, session: SessionInfo, user_id: str) -> dict[str, str | None] | None:
    solution_id = getattr(session, "solution_id", None)
    if not solution_id:
        return None
    solution_registry = getattr(engine, "solution_registry", getattr(engine, "_solution_registry", None))
    if solution_registry is None:
        raise HTTPException(500, "Solution registry is not available")
    try:
        return _solution_to_manifest_subset(
            solution_registry.get(solution_id),
            user_id,
            getattr(session, "biz_role_id", None),
        )
    except SolutionNotFound as exc:
        raise HTTPException(422, str(exc)) from exc


def _session_to_dict(session: SessionInfo, viewer_user_id: str | None = None) -> dict[str, Any]:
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
        "biz_role_id": getattr(session, "biz_role_id", None),
        "template_id": session.template_id,
        "model": getattr(session, "model", None),
        "shared": session.shared,
        "memory_enabled": bool(getattr(session, "memory_enabled", True)),
        "is_persistent": bool(getattr(session, "is_persistent", False)),
        "primary_skill_id": getattr(session, "primary_skill_id", None),
        "bound_skill_id": getattr(session, "bound_skill_id", None),
        "replay_state": getattr(session, "replay_state", None),
        "is_pinned": bool(getattr(session, "is_pinned", False)),
        "pinned_at": getattr(session, "pinned_at", None),
        "is_example": bool(getattr(session, "is_example", False)),
    }
    if viewer_user_id is not None:
        d["viewer_role"] = "owner" if is_owner else "viewer"
    return d


def _search_hit_to_dict(hit, viewer_user_id: str | None = None) -> dict[str, Any]:
    """搜索结果项：在 SessionInfo 序列化基础上附加 ``match`` 字段。

    ``match.snippet`` 仅在 field='content' 时非空；前端用它在会话项下方
    渲染 "…关键词…" 的命中预览。
    """
    payload = _session_to_dict(hit.info, viewer_user_id)
    snippet = hit.match.snippet
    payload["match"] = {
        "field": hit.match.field,
        "snippet": (
            None
            if snippet is None
            else {"role": snippet.role, "text": snippet.text}
        ),
    }
    return payload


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
    session = _get_readable_session(engine, session_id, user_id)
    if bool(getattr(session, "is_persistent", False)) and session.user_id != user_id:
        raise HTTPException(403, "Access denied")  # 持久会话已禁止分享，防御性兜底
    engine.session_manager.assert_modern_layout(session_id)
    return engine.session_manager.sandbox_workspace_for_session(session_id).resolve()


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


log = logging.getLogger(__name__)


def _sync_skill_resource_index(sandbox: Path, *paths: Path) -> None:
    """Rebuild README.md / SKILL.md managed block when a skill_data/resource/ file changes."""
    try:
        from blade_agent.host.skills.info import _generate_readme
    except Exception as exc:  # pragma: no cover - defensive
        log.debug("Skill resource index helper unavailable: %s", exc)
        return

    sandbox_resolved = sandbox.resolve()
    skill_data_root = sandbox_resolved / "skill_data"
    resource_root = skill_data_root / "resource"
    seen: set[Path] = set()
    for p in paths:
        try:
            resolved_path = p.resolve(strict=False)
        except OSError:
            continue
        # Resource index lives in resource_root; nested paths (e.g. a
        # subdirectory) still imply the resource list might have changed.
        if resource_root not in resolved_path.parents and resolved_path != resource_root:
            continue
        if resource_root in seen:
            continue
        seen.add(resource_root)
        # If skill_data itself is gone there's nothing left to rewrite. But if
        # only resource/ has been removed we still need to run _generate_readme
        # so it clears the managed block in SKILL.md (otherwise the prompt keeps
        # advertising resources that no longer exist).
        if not skill_data_root.is_dir():
            continue
        try:
            _generate_readme(resource_root)
        except Exception as exc:
            log.warning("Failed to sync skill resource index: %s", exc)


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
    biz_role_id: str | None = None
    template_id: TemplateId | None = None
    primary_skill_id: str | None = None
    model: str | None = None
    software_factory_id: int | None = None
    memory_enabled: bool | None = None
    is_persistent: bool = False

    @model_validator(mode="after")
    def validate_top_level_ids(self) -> CreateSessionRequest:
        if self.solution_id and self.template_id:
            raise ValueError("solution_id and template_id are mutually exclusive")
        if self.solution_id and self.primary_skill_id:
            raise ValueError("solution_id and primary_skill_id are mutually exclusive")
        if self.biz_role_id and not self.solution_id:
            raise ValueError("biz_role_id requires solution_id")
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


class ShareFileRequest(BaseModel):
    source_path: str
    link_name: str = ""
    share_folder: str = ""


class UpdateSessionRequest(BaseModel):
    intent: str | None = None


class PinSessionRequest(BaseModel):
    pinned: bool


class CreateReplaySessionRequest(BaseModel):
    speed: Literal[1, 2, 5] = 5


class UpdateReplaySessionRequest(BaseModel):
    speed: Literal[1, 2, 5] | None = None
    status: Literal["autonomous"] | None = None


class TokenizePromptRequest(BaseModel):
    prompt: str
    model: str | None = None


class TokenizeMessagesRequest(BaseModel):
    messages: list[dict[str, Any]]
    model: str | None = None
    add_generation_prompt: bool = True
    enable_thinking: bool | None = None
    tools: list[dict[str, Any]] | None = None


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


def _fallback_system_prompt_tokens(nodes: list[dict[str, Any]]) -> int:
    if not nodes:
        return 0
    node_ids = {str(node.get("id")) for node in nodes if node.get("id")}
    roots = [node for node in nodes if not node.get("parent_id") or str(node.get("parent_id")) not in node_ids]

    def _prompt_tokens(node: dict[str, Any]) -> int:
        usage = node.get("usage")
        if not isinstance(usage, dict):
            return 0
        value = usage.get("prompt_tokens")
        return value if isinstance(value, int) and value > 0 else 0

    root_prompts = [_prompt_tokens(node) for node in roots]
    root_candidates = [value for value in root_prompts if value > 0]
    if root_candidates:
        return min(root_candidates)

    all_prompts = [_prompt_tokens(node) for node in nodes]
    all_candidates = [value for value in all_prompts if value > 0]
    return min(all_candidates) if all_candidates else 0


def _fallback_history_token_breakdown(nodes: list[dict[str, Any]]) -> dict[str, int]:
    """Fallback for split token fields in history response.

    When accurate decomposition is unavailable, keep consistency by assigning
    the whole baseline to `system_prompt_tokens` and `tools_tokens` to 0.
    """
    return {
        "system_prompt_tokens": _fallback_system_prompt_tokens(nodes),
        "tools_tokens": 0,
    }


class SharingRequest(BaseModel):
    shared: bool


class SessionMemoryRequest(BaseModel):
    memory_enabled: bool


@router.get("")
def list_sessions(
    template_id_prefix: str | None = None,
    q: str | None = Query(None),
    limit: int = Query(20, ge=1),
    offset: int = Query(0, ge=0),
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    ensure_user_examples_imported(
        user_id=user_id,
        engine=engine,
        user_db=get_user_db(),
        import_session_zip=import_session_zip,
    )
    normalized_q = (q or "").strip()
    if normalized_q:
        result = engine.search_sessions(
            q=normalized_q,
            user_id=user_id,
            template_id_prefix=template_id_prefix or None,
            limit=limit,
            offset=offset,
        )
        return {
            "items": [_search_hit_to_dict(hit, user_id) for hit in result.hits],
            "total": result.total,
            "limit": limit,
            "offset": offset,
            "content_match_truncated": result.content_match_truncated,
        }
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
def create_session(body: CreateSessionRequest, user_id: str = Depends(get_current_user_id)):
    # Check license if enabled
    if is_license_check_enabled():
        result = check_license()
        if not result["validate"]:
            raise HTTPException(500, "License无效  " + result.get("message", ""))

    engine = get_engine()
    try:
        validate_allowed_model(body.model)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    try:
        solution_id = body.solution_id
        biz_role_id = body.biz_role_id
        solution_registry = getattr(engine, "solution_registry", None)
        if solution_id and solution_registry is not None:
            solution = solution_registry.get(solution_id)
            roles = list(getattr(solution, "roles", ()))
            whitelist = get_user_db().get_biz_role_whitelist(user_id, solution_id)
            available_roles = (
                roles
                if whitelist is None
                else [role for role in roles if role.id in set(whitelist)]
            )
            if not available_roles:
                raise HTTPException(403, "No available BizRole for this solution")
            if biz_role_id is None and len(available_roles) == 1:
                biz_role_id = available_roles[0].id
            elif biz_role_id is None:
                raise HTTPException(422, "biz_role_id is required for this solution")
            if biz_role_id not in {role.id for role in available_roles}:
                raise HTTPException(403, "BizRole is not available for this user")
        template_id = body.template_id
        create_kwargs = {
            "user_id": user_id,
            "model": body.model,
            "solution_id": solution_id,
            "primary_skill_id": body.primary_skill_id,
            "is_persistent": body.is_persistent,
        }
        memory_enabled = body.memory_enabled
        if memory_enabled is None:
            pref = get_user_db().get_preference(user_id, "memory.enabled")
            memory_enabled = pref != "false"
        create_kwargs["memory_enabled"] = memory_enabled
        if biz_role_id is not None:
            create_kwargs["biz_role_id"] = biz_role_id
        if template_id is not None:
            create_kwargs["template_id"] = template_id
        if body.software_factory_id is not None:
            from blade_agent.server.deps import get_software_factory_store
            sf_store = get_software_factory_store()
            sf_id = body.software_factory_id
            def _pre_init_hook(sid: str, workspace: Path) -> None:
                sf_store.ensure_session_share_link(sf_id, workspace)
            create_kwargs["pre_init_hook"] = _pre_init_hook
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
    detail["solution"] = _session_solution_subset(engine, session, user_id)
    # v2：单个 session detail 带上主 skill 快照，供 ship-attack 页面渲染骨架使用
    detail["primary_skill_snapshot"] = engine.session_manager.read_primary_skill_snapshot(
        session_id,
    )
    if detail["viewer_role"] == "owner":
        read_session_setup = getattr(engine.session_manager, "read_session_setup_snapshot", None)
        detail["session_setup"] = read_session_setup(session_id) if read_session_setup else None
    else:
        detail["session_setup"] = None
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


@router.patch("/{session_id}/pin")
def pin_session(
    session_id: str,
    body: PinSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    updated = engine.set_session_pinned(session_id, body.pinned)
    if updated is None:
        raise HTTPException(404, "Session not found")
    return _session_to_dict(updated, user_id)


@router.delete("/{session_id}")
async def delete_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    # 清理会话级临时环境变量，避免已删除会话的 runtime_env（可能含敏感值）长期驻留内存。
    get_runtime_env_store().clear(session_id)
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
    payload = engine.list_history(session_id)
    nodes = payload.get("nodes", [])
    try:
        system_stats = engine.get_session_system_prompt_tokens(session_id)
        tools_stats = engine.estimate_session_tools_tokens(session_id)
        system_tokens = system_stats.get("system_prompt_tokens")
        tools_tokens = tools_stats.get("tools_tokens_estimate")
        if (
            not isinstance(system_tokens, int) or system_tokens < 0
            or not isinstance(tools_tokens, int) or tools_tokens < 0
        ):
            raise ValueError("invalid history token breakdown")
        payload["system_prompt_tokens"] = system_tokens
        payload["tools_tokens"] = tools_tokens
        payload["tokenizer_model"] = system_stats.get("model")
    except Exception:
        payload.update(_fallback_history_token_breakdown(nodes))
        payload["tokenizer_model"] = None
    return payload


@router.post("/tokenize/prompt")
def tokenize_prompt(
    body: TokenizePromptRequest,
):
    engine = get_engine()
    try:
        return engine.tokenize_prompt(body.prompt, model=body.model)
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/tokenize/messages")
def tokenize_messages(
    body: TokenizeMessagesRequest,
):
    engine = get_engine()
    try:
        return engine.tokenize_messages_detail(
            body.messages,
            model=body.model,
            add_generation_prompt=body.add_generation_prompt,
            enable_thinking=body.enable_thinking,
            tools=body.tools,
        )
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc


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
    session = _get_owned_session(engine, session_id, user_id)
    if body.shared and bool(getattr(session, "is_persistent", False)):
        raise HTTPException(400, "持久会话不支持分享")
    engine.update_session_shared(session_id, body.shared)
    return {"shared": body.shared}


@router.patch("/{session_id}/memory")
def update_session_memory(
    session_id: str,
    body: SessionMemoryRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    engine.update_session_memory_enabled(session_id, body.memory_enabled)
    return {"memory_enabled": body.memory_enabled}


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
    return engine.get_skill_stats(session_id, registry_token=get_registry_pat_for_user(auth.user_id))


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
def list_dir(session_id: str, dir_path: str, user_id: str = Depends(get_current_user_id)):
    """List files in a directory under a session's sandbox."""
    sandbox = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(sandbox, dir_path)
    if not resolved.exists() or not resolved.is_dir():
        return []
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
                "path": _to_sandbox_path(sandbox, child),
                "is_dir": child.is_dir() and not child.is_symlink(),
                "created_at": created_at,
                "tags": [] if child.is_dir() else read_file_tags(child),
            }
        )
    entries.sort(key=lambda entry: entry["created_at"])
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
        if not isinstance(parsed_paths, list) or any(not isinstance(path, str) for path in parsed_paths):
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
                    set_file_tags(target_file, [USER_UPLOAD_FILE_TAG])
                    uploaded.append(target_name_for_response)
                    synced_targets.append(target_file)
        except Exception:
            _safe_unlink_file(tmp_file)
            failed.append(target_name)
        finally:
            await upload.close()

    if synced_targets:
        _sync_skill_resource_index(sandbox, *synced_targets)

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
        _sync_skill_resource_index(sandbox, resolved)
        return {"deleted": True}
    _safe_delete_tree(resolved)
    _sync_skill_resource_index(sandbox, resolved)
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
    _sync_skill_resource_index(sandbox, resolved, target)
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
    _sync_skill_resource_index(sandbox, target)
    return {"path": _to_sandbox_path(sandbox, target)}


SHARE_EXCLUDED_NAMES: set[str] = {
    "__pycache__",
    "node_modules",
    ".git",
    ".venv",
    ".env",
    ".tox",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".next",
    ".nuxt",
    "dist",
    "build",
    ".DS_Store",
    "Thumbs.db",
}


def _is_share_excluded(name: str) -> bool:
    """判断文件/目录名是否应在共享时排除。"""
    return name.startswith(".") or name in SHARE_EXCLUDED_NAMES


def _share_copy_tree(source: Path, target: Path) -> None:
    """递归复制目录到共享区，跳过排除项。"""
    target.mkdir(parents=True, exist_ok=True)
    for item in sorted(source.iterdir(), key=lambda p: p.name):
        if _is_share_excluded(item.name):
            continue
        if item.is_symlink():
            continue
        dst = target / item.name
        if item.is_dir():
            _share_copy_tree(item, dst)
        elif item.is_file():
            shutil.copy2(item, dst, follow_symlinks=False)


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

    sandbox = _require_session_sandbox(session_id, user_id)
    source = _resolve_sandbox_path(sandbox, source_path)
    if not source.exists():
        raise HTTPException(404, "Source not found")
    _reject_symlink_path(source)

    share_dir = _resolve_sandbox_path(sandbox, ".share", follow_leaf=False)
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
            sandbox,
            str(Path(".share") / relative_folder),
            follow_leaf=False,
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
        "path": _to_sandbox_path(sandbox, target_link),
        "target": _to_sandbox_path(sandbox, source),
    }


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
    if is_license_check_enabled():
        result = check_license()
        if not result["validate"]:
            raise HTTPException(500, "License无效  " + result.get("message", ""))

    engine = get_engine()
    return import_session_archive(engine, file, name, user_id, solution_id=solution_id)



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
    except Exception as e:
        raise HTTPException(500, f"Failed to write file: {e}") from e
    _sync_skill_resource_index(sandbox, resolved)
    return {"success": True}
