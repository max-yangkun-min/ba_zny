"""Filesystem helpers for agent board project lifecycle."""

from __future__ import annotations

import logging
import os
import re
import shutil
import stat
from pathlib import Path
from typing import Callable

from fastapi import HTTPException

from blade_agent.host.agent_board.models import AgentBoardProject
from blade_agent.host.container_paths import AGENT_WORKSPACE_DIR_NAME

logger = logging.getLogger(__name__)

ResolveDirPath = Callable[[str, Path], Path]
RESERVED_SESSION_ROOT_NAMES = {"users"}


def validate_linked_session_id(session_id: str) -> str:
    cleaned = session_id.strip()
    if not cleaned or "/" in cleaned or "\\" in cleaned or cleaned in {".", ".."}:
        raise HTTPException(400, "会话 ID 不合法")
    return cleaned


def is_reserved_stale_session_root(session_id: str) -> bool:
    return session_id in RESERVED_SESSION_ROOT_NAMES or session_id.startswith(".")


def name_to_project_folder(name: str) -> str:
    folder = re.sub(r"\s+", "-", name.strip().lower())
    folder = re.sub(r"[^\w\u4e00-\u9fff-]", "", folder, flags=re.UNICODE)
    return folder[:60] or "新建项目"


def is_session_workspace_root(dir_path: str) -> bool:
    current_visible = dir_path.rstrip("/")
    workspace_parent = f"/root/{AGENT_WORKSPACE_DIR_NAME}"
    if not current_visible.startswith(f"{workspace_parent}/"):
        return False
    relative = current_visible.removeprefix(f"{workspace_parent}/")
    return bool(relative) and "/" not in relative


def rename_project_dir(
    project: AgentBoardProject,
    next_name: str | None,
    user_home: Path,
    resolve_dir_path: ResolveDirPath,
) -> str | None:
    if next_name is None or next_name == project.name:
        return None
    if is_session_workspace_root(project.dir_path):
        return None
    current_visible = project.dir_path.rstrip("/")
    current_parent = current_visible.rsplit("/", 1)[0] if "/" in current_visible else "/root"
    if not current_parent or current_parent == current_visible:
        current_parent = "/root"
    next_dir_path = f"{current_parent}/{name_to_project_folder(next_name)}"
    if next_dir_path == project.dir_path:
        return None

    current_dir = resolve_dir_path(project.dir_path, user_home)
    next_dir = resolve_dir_path(next_dir_path, user_home)
    if not current_dir.exists():
        raise HTTPException(404, f"目录不存在: {project.dir_path}")
    if not current_dir.is_dir():
        raise HTTPException(400, "项目路径不是目录")
    if next_dir.exists():
        raise HTTPException(409, f"目录已存在: {next_dir_path}")
    next_dir.parent.mkdir(parents=True, exist_ok=True)
    try:
        current_dir.rename(next_dir)
    except OSError as exc:
        logger.exception(
            "failed to rename agent board project dir: %s -> %s",
            current_dir,
            next_dir,
        )
        raise HTTPException(500, "重命名云电脑项目目录失败") from exc
    return next_dir_path


def rmtree(path: Path) -> None:
    def _onexc(func, target, exc):
        if isinstance(exc, PermissionError):
            os.chmod(target, stat.S_IWRITE)
            func(target)
            return
        raise exc

    shutil.rmtree(path, onexc=_onexc)


def delete_project_dir(
    project: AgentBoardProject,
    user_home: Path,
    resolve_dir_path: ResolveDirPath,
) -> None:
    project_dir = resolve_dir_path(project.dir_path, user_home).resolve()
    validate_project_dir_deletable(project, user_home, resolve_dir_path)
    if not project_dir.exists():
        return
    try:
        rmtree(project_dir)
    except OSError as exc:
        logger.exception("failed to delete agent board project dir: %s", project_dir)
        raise HTTPException(500, "删除云电脑项目目录失败") from exc


def validate_project_dir_deletable(
    project: AgentBoardProject,
    user_home: Path,
    resolve_dir_path: ResolveDirPath,
) -> None:
    project_dir = resolve_dir_path(project.dir_path, user_home).resolve()
    user_home_resolved = user_home.resolve()
    if project_dir == user_home_resolved:
        raise HTTPException(400, "不能删除用户根目录")
    if project_dir == (user_home_resolved / AGENT_WORKSPACE_DIR_NAME):
        raise HTTPException(400, "不能删除智能助手工作空间根目录")
    if not project_dir.exists():
        return
    if not project_dir.is_dir():
        raise HTTPException(400, "项目路径不是目录")


def remove_dir_if_exists(path: Path, *, error_message: str) -> None:
    if not path.exists():
        return
    if not path.is_dir():
        raise HTTPException(400, "待删除路径不是目录")
    try:
        rmtree(path)
    except OSError as exc:
        logger.exception("failed to delete directory: %s", path)
        raise HTTPException(500, error_message) from exc


def linked_session_dirs(session_id: str, manager) -> list[Path]:
    paths = [manager.session_root(session_id)]
    session = manager.index.get(session_id)
    if session is not None and session.is_persistent and session.user_id:
        user_home = manager.user_home_for_session(session_id) or manager.local_user_home(
            session.user_id
        )
        paths.append(user_home / AGENT_WORKSPACE_DIR_NAME / session_id)
    return paths


def validate_linked_sessions(project_id: int, store, engine, user_id: str) -> None:
    for linked_session in store.list_sessions(project_id):
        session_id = validate_linked_session_id(linked_session.session_id)
        session = engine.session_manager.index.get(session_id)
        if session is None and is_reserved_stale_session_root(session_id):
            raise HTTPException(400, "会话 ID 不合法")
        if session is not None and session.user_id != user_id:
            raise HTTPException(403, "关联会话不属于当前用户")


async def delete_linked_sessions(
    project_id: int,
    store,
    engine,
    user_id: str,
    user_home: Path,
) -> None:
    sessions = store.list_sessions(project_id)
    if not sessions:
        return
    for linked_session in sessions:
        session_id = validate_linked_session_id(linked_session.session_id)
        session = engine.session_manager.index.get(session_id)
        if session is None:
            if is_reserved_stale_session_root(session_id):
                raise HTTPException(400, "会话 ID 不合法")
            for session_dir in (
                engine.session_manager.session_root(session_id),
                user_home / AGENT_WORKSPACE_DIR_NAME / session_id,
            ):
                remove_dir_if_exists(session_dir, error_message="删除关联会话目录失败")
            continue
        if session.user_id != user_id:
            raise HTTPException(403, "关联会话不属于当前用户")
        session_dirs = linked_session_dirs(session_id, engine.session_manager)
        try:
            await engine.delete_session_async(session_id)
        except Exception as exc:
            logger.exception(
                "failed to cleanup linked agent board session runtime: %s",
                session_id,
            )
            raise HTTPException(500, "删除关联会话失败") from exc
        for session_dir in session_dirs:
            remove_dir_if_exists(session_dir, error_message="删除关联会话目录失败")
