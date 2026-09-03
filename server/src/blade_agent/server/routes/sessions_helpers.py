"""Helpers for session routes."""

from __future__ import annotations

import logging
import os
import shutil
import stat
import sys
from pathlib import Path
from typing import Any

from fastapi import HTTPException

from blade_agent.host.sessions import SessionInfo, SessionStatus
from blade_agent.host.solutions import Solution, solution_ref_to_dict
from blade_agent.server.deps import (
    get_agent_board_store_optional,
    get_engine,
    get_session_runtime_index,
    get_user_db,
)
from blade_agent.server.solution_layout_builder import solution_has_layout

MAX_UPLOAD_FILE_SIZE = 1000 * 1024 * 1024
EXCEL_EXTENSIONS = {".xlsx", ".xls", ".xlsm", ".xlsb"}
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
DOWNLOAD_DIR_IGNORED_DIR_NAMES = {
    "__pycache__",
    ".cache",
    ".git",
    ".mypy_cache",
    ".next",
    ".nuxt",
    ".pnpm-store",
    ".pytest_cache",
    ".ruff_cache",
    ".tox",
    ".turbo",
    ".venv",
    ".vite",
    ".yarn",
    "build",
    "coverage",
    "dist",
    "env",
    "node_modules",
    "venv",
}
DIRECTORY_OPEN_FLAGS = os.O_RDONLY
if hasattr(os, "O_DIRECTORY"):
    DIRECTORY_OPEN_FLAGS |= os.O_DIRECTORY
if hasattr(os, "O_NOFOLLOW"):
    DIRECTORY_OPEN_FLAGS |= os.O_NOFOLLOW
HIDDEN_WORKSPACE_DIR_NAMES = {"__pycache__"}
HIDDEN_WORKSPACE_FILE_SUFFIXES = {".pyc", ".pyo"}
USER_UPLOAD_FILE_TAG = "用户上传"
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

log = logging.getLogger(__name__)


_CONSOLE_RUN_STATES = {"live", "stale", "interrupted", "waiting", "completed", "failed"}


def derive_run_state(status: SessionStatus, *, is_live: bool) -> str:
    """Return the single server-side run state used by the session console."""
    if status in {SessionStatus.CREATED, SessionStatus.RUNNING}:
        return "live" if is_live else "stale"
    if status is SessionStatus.WAITING_FOR_INPUT:
        return "waiting"
    return status.value


def console_source(session_type: str | None, *, board_task_id: int | None = None) -> str:
    """Map board linkage metadata to the small public console vocabulary."""
    if board_task_id is not None:
        return "board_task"
    if session_type:
        return "board_conversation"
    return "chat"


def _solution_to_manifest_subset(
    solution: Solution,
    user_id: str,
    selected_biz_role_id: str | None = None,
    solution_scope_id: str | None = None,
) -> dict[str, Any]:
    all_roles = list(getattr(solution, "roles", ()))
    selected_role = next((role for role in all_roles if role.id == selected_biz_role_id), None)
    selected_initial_message = getattr(selected_role, "initial_message", None)
    selected_preview = getattr(selected_role, "preview", None)
    roles = all_roles
    whitelist = _get_biz_role_whitelist(
        user_id,
        solution_scope_id or solution.id,
    )
    if whitelist is not None:
        allowed = set(whitelist)
        roles = [role for role in roles if role.id in allowed]
    result = {
        "id": solution.id,
        "name": solution.name,
        "version": solution.version,
        "description": solution.description,
        "layout_type": getattr(selected_role, "layout_type", None) or solution.layout_type or "default",
        "initial_message": (
            selected_initial_message if selected_initial_message is not None else solution.initial_message
        ),
        "data": getattr(solution, "data", None),
        "ui_config": getattr(solution, "ui_config", None),
        "roles": [_role_to_manifest_subset(solution, role) for role in roles],
    }
    preview = selected_preview if selected_preview is not None else getattr(solution, "preview", None)
    if preview is not None:
        result["preview"] = preview
    if solution_has_layout(solution):
        result["layout"] = {
            "available": True,
            "source_dir": "layout",
            "entry": "index.ts",
            "export": "SolutionLayout",
        }
    return result


def _role_to_manifest_subset(solution: Solution, role: Any) -> dict[str, Any]:
    result = {
        "id": role.id,
        "name": role.name,
        "description": role.description,
        "version": getattr(role, "version", ""),
        "layout_type": getattr(role, "layout_type", None) or solution.layout_type or "default",
        "initial_message": (
            getattr(role, "initial_message", None)
            if getattr(role, "initial_message", None) is not None
            else solution.initial_message
        ),
    }
    preview = (
        getattr(role, "preview", None)
        if getattr(role, "preview", None) is not None
        else getattr(solution, "preview", None)
    )
    if preview is not None:
        result["preview"] = preview
    return result


def _get_biz_role_whitelist(user_id: str, solution_id: str) -> list[str] | None:
    try:
        user_db = get_user_db()
    except AssertionError:
        sessions_module = sys.modules.get("blade_agent.server.routes.sessions")
        route_get_user_db = getattr(sessions_module, "get_user_db", None)
        if route_get_user_db is None or route_get_user_db is get_user_db:
            return None
        user_db = route_get_user_db()
    return user_db.get_biz_role_whitelist(user_id, solution_id)


def _session_solution_subset(engine, session: SessionInfo, user_id: str) -> dict[str, Any] | None:
    # 走 get_session_solution 而不是 registry.get:
    # - test session 的草稿 solution 只在 session-local,registry 里没有
    # - SDK 临时上传的 solution 只有会话快照,没有正式 solution_ref
    # - 冷启动的草稿 session 也不在 registry,workspace 兜底由 chat 路径负责
    # 这里只覆盖 session-local + registry 两个快路径,够 session detail 渲染
    # 用(详情页要的是 id/name/version,缺失时允许返 None 而不是 422)。
    solution = engine.get_session_solution(session.id)
    if solution is None:
        return None
    solution_scope_id = session.solution_id or solution.id
    result = _solution_to_manifest_subset(
        solution,
        user_id,
        getattr(session, "biz_role_id", None),
        solution_scope_id,
    )
    return result


def _session_to_dict(
    session: SessionInfo,
    viewer_user_id: str | None = None,
    *,
    include_env: bool = False,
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
        "solution_ref": (
            solution_ref_to_dict(session.solution_ref)
            if getattr(session, "solution_ref", None) is not None
            else None
        ),
        "biz_role_id": getattr(session, "biz_role_id", None),
        "workspace_id": getattr(session, "workspace_id", None),
        "workspace_path": _session_workspace_path(session) if is_owner else None,
        "template_id": session.template_id,
        "model": getattr(session, "model", None),
        "compaction_ratio": getattr(session, "compaction_ratio", None),
        "enable_thinking": _session_enable_thinking(session.id),
        "shared": session.shared,
        "memory_enabled": bool(getattr(session, "memory_enabled", True)),
        "is_persistent": bool(getattr(session, "is_persistent", False)),
        "is_headless": bool(getattr(session, "is_headless", False)),
        "primary_skill_id": getattr(session, "primary_skill_id", None),
        "bound_skill_id": getattr(session, "bound_skill_id", None),
        "replay_state": getattr(session, "replay_state", None),
        "is_pinned": bool(getattr(session, "is_pinned", False)),
        "pinned_at": getattr(session, "pinned_at", None),
        "is_example": bool(getattr(session, "is_example", False)),
        "disable_tools": list(getattr(session, "disable_tools", ()) or ()),
        "ba_version": getattr(session, "ba_version", None),
        "sandbox_version": getattr(session, "sandbox_version", None),
        "chat_project_id": getattr(session, "chat_project_id", None),
    }
    try:
        runtime_binding = get_session_runtime_index().get(session.id)
    except Exception:
        runtime_binding = None
    d["runtime_type"] = runtime_binding.runtime_type if runtime_binding else "sandbox"
    d["daemon_id"] = runtime_binding.daemon_id if runtime_binding else None
    d["agent_runtime_id"] = runtime_binding.agent_runtime_id if runtime_binding else None
    # session_env 可能含 API token 等凭证，仅在明确需要的 detail/update 响应中返回，
    # 不进入 list/search 等汇总响应，避免凭证被批量序列化和缓存。
    if include_env and is_owner:
        d["env"] = dict(getattr(session, "session_env", {}) or {})
    if viewer_user_id is not None:
        d["viewer_role"] = "owner" if is_owner else "viewer"
    ports = _sandbox_ports_for_session(session.id)
    if ports:
        d["ports"] = ports
    return d


def _session_workspace_path(session: SessionInfo) -> str | None:
    try:
        resolver = getattr(
            get_engine().session_manager,
            "workspace_display_path",
            None,
        )
        if callable(resolver):
            return str(resolver(session.id))
    except Exception:
        pass
    return getattr(session, "workspace_path", None)


def _session_enable_thinking(session_id: str) -> bool | None:
    try:
        return get_engine().session_manager.get_session_config(session_id).enable_thinking
    except Exception:
        return None


def _sandbox_ports_for_session(session_id: str) -> list[dict[str, int]]:
    sources: list[Any] = []
    try:
        sources.extend(get_engine().session_manager.read_sandbox_ports(session_id))
    except Exception:
        pass

    ports: dict[int, int] = {}
    for binding in sources:
        if isinstance(binding, dict):
            host_port = binding.get("host_port")
            container_port = binding.get("container_port")
        else:
            host_port = getattr(binding, "host_port", None)
            container_port = getattr(binding, "container_port", None)
        if host_port is not None and container_port is not None:
            ports[int(container_port)] = int(host_port)
    return [
        {"container_port": container_port, "host_port": host_port}
        for container_port, host_port in sorted(ports.items())
    ]


def _search_hit_to_dict(hit, viewer_user_id: str | None = None) -> dict[str, Any]:
    """搜索结果项：在 SessionInfo 序列化基础上附加 ``match`` 字段。

    ``match.snippet`` 仅在 field='content' 时非空；前端用它在会话项下方
    渲染 "…关键词…" 的命中预览。
    """
    payload = _session_to_dict(hit.info, viewer_user_id)
    snippet = hit.match.snippet
    payload["match"] = {
        "field": hit.match.field,
        "snippet": None if snippet is None else {"role": snippet.role, "text": snippet.text},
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


def _is_session_project_member(session_id: str, user_id: str) -> bool:
    """True if ``session_id`` belongs to a project the user is a member of.

    Enables project-scoped read-only collaboration: any member may read a
    session owned by another member. Write access is never granted here.
    """
    store = get_agent_board_store_optional()
    if store is None:
        return False
    project = store.get_by_session(session_id)
    if project is None:
        return False
    return store.is_member(project.id, user_id)


def _get_readable_session(engine, session_id: str, user_id: str):
    session = _get_session_or_404(engine, session_id)
    if session.user_id == user_id or session.shared:
        return session
    if _is_session_project_member(session_id, user_id):
        return session
    raise HTTPException(403, "Access denied")


def _get_session_turns(
    engine,
    session_id: str,
    *,
    include_context_content: bool = True,
):
    entries = engine.get_messages(session_id)
    if include_context_content:
        return entries
    redacted: list[dict[str, Any]] = []
    for entry in entries:
        if entry.get("kind") != "context" or "message" not in entry:
            redacted.append(entry)
            continue
        safe_entry = dict(entry)
        safe_entry.pop("message", None)
        redacted.append(safe_entry)
    return redacted


class SandboxContext:
    """sandbox 路径 + 用户文件目录，供文件 API 路径解析使用。"""
    __slots__ = ("sandbox", "user_home")

    def __init__(self, sandbox: Path, user_home: Path | None) -> None:
        self.sandbox = sandbox
        self.user_home = user_home


def ensure_session_user_home(engine: Any, session: Any) -> Path | None:
    """确保持久会话先注册 Blade OS 用户文件目录，再解析 workspace。"""
    if session is None or not getattr(session, "user_id", None):
        return None
    session_manager = getattr(engine, "session_manager", None)
    session_id = getattr(session, "id", None)
    if session_manager is None or not session_id:
        return None
    user_home = session_manager.user_home_for_session(session_id)
    if user_home is not None:
        return user_home
    resolve_user_home = getattr(engine, "_resolve_user_home_host_path", None)
    if not callable(resolve_user_home):
        return None
    user_home = resolve_user_home(session)
    if not isinstance(user_home, Path):
        return None
    if user_home is not None:
        session_manager.register_user_home(session.user_id, user_home)
    return user_home


async def ensure_session_user_home_async(engine: Any, session: Any) -> Path | None:
    """Resolve a session HOME without blocking an async request handler."""
    if session is None or not getattr(session, "user_id", None):
        return None
    session_manager = getattr(engine, "session_manager", None)
    session_id = getattr(session, "id", None)
    if session_manager is None or not session_id:
        return None
    user_home = session_manager.user_home_for_session(session_id)
    if user_home is not None:
        return user_home
    ensure_user_home = getattr(engine, "ensure_user_home_async", None)
    if not callable(ensure_user_home):
        return None
    await engine.ensure_user_home_async(session.user_id)
    # Local development intentionally stays unregistered and keeps the
    # historical per-session .root mapping. Blade OS resolution registers the
    # authoritative shared HOME as a side effect.
    return session_manager.user_home_for_session(session_id)


def _sandbox_context(
    engine: Any,
    session: Any,
    user_id: str,
    user_home: Path | None,
) -> SandboxContext:
    sandbox = engine.session_manager.sandbox_workspace_for_session(session.id).resolve()
    if session.user_id != user_id:
        # Shared viewers may access the shared session workspace, never the
        # owner's persistent HOME or sibling session workspaces.
        user_home = None
    if user_home is None:
        user_home = sandbox / ".root"
    return SandboxContext(sandbox, user_home)


def _require_session_sandbox(session_id: str, user_id: str) -> SandboxContext:
    engine = get_engine()
    session = _get_readable_session(engine, session_id, user_id)
    engine.session_manager.assert_modern_layout(session_id)
    user_home = ensure_session_user_home(engine, session)
    return _sandbox_context(engine, session, user_id, user_home)


async def _require_session_sandbox_async(
    session_id: str, user_id: str
) -> SandboxContext:
    engine = get_engine()
    session = _get_readable_session(engine, session_id, user_id)
    engine.session_manager.assert_modern_layout(session_id)
    user_home = (
        None
        if session.user_id != user_id
        else await ensure_session_user_home_async(engine, session)
    )
    return _sandbox_context(engine, session, user_id, user_home)


async def _require_owned_session_sandbox_async(
    session_id: str, user_id: str
) -> SandboxContext:
    engine = get_engine()
    session = _get_owned_session(engine, session_id, user_id)
    engine.session_manager.assert_modern_layout(session_id)
    user_home = await ensure_session_user_home_async(engine, session)
    return _sandbox_context(engine, session, user_id, user_home)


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


def _sync_skill_resource_index(sandbox: Path, *paths: Path) -> None:
    """If any of `paths` lives under `<sandbox>/skill_data/resource/`, rebuild
    that directory's README.md and the managed block in SKILL.md.

    Called from the file-browser mutation endpoints (delete / rename / copy
    target / write) so that hand-editing or deleting a resource JSON file
    keeps the auto-generated docs in sync, matching the behaviour of the
    `skill-add-resource` / `skill-delete-resource` API paths.
    """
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
                if entry.name in DOWNLOAD_DIR_IGNORED_DIR_NAMES:
                    continue
                raise HTTPException(400, "Symbolic links are not supported")
            if entry.is_dir(follow_symlinks=False):
                if entry.name in DOWNLOAD_DIR_IGNORED_DIR_NAMES:
                    continue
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


def _reject_symlink_path(path: Path) -> None:
    if path.is_symlink():
        raise HTTPException(400, "Symbolic links are not supported")


_PROTECTED_USER_HOME_DIRS = {"文档", "图片", "视频", "音乐", "项目", "数据集", "智能助手工作空间"}


def _reject_sandbox_root_operation(path: Path, sandbox: Path, *, user_home: Path | None = None) -> None:
    if path == sandbox:
        raise HTTPException(400, "cannot operate on sandbox root")
    if user_home is not None:
        user_home_resolved = user_home.resolve()
        # 用户文件根目录本身不可操作
        if path.resolve() == user_home_resolved:
            raise HTTPException(403, "用户文件根目录不允许操作")
        # 用户文件目录下的根级默认文件夹不可删除/重命名
        if path.parent.resolve() == user_home_resolved and path.name in _PROTECTED_USER_HOME_DIRS:
            raise HTTPException(403, f"默认文件夹「{path.name}」不允许操作")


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
