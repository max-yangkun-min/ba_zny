"""Filesystem helpers for agent board project lifecycle."""

from __future__ import annotations

import logging
import os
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


def managed_project_container_path(project_id: int) -> str:
    """Return the stable container path owned by a software factory project."""
    return f"/root/projects/p-{project_id}"


def validate_linked_session_id(session_id: str) -> str:
    cleaned = session_id.strip()
    if not cleaned or "/" in cleaned or "\\" in cleaned or cleaned in {".", ".."}:
        raise HTTPException(400, "会话 ID 不合法")
    return cleaned


def is_reserved_stale_session_root(session_id: str) -> bool:
    return session_id in RESERVED_SESSION_ROOT_NAMES or session_id.startswith(".")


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
