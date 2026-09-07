"""CRUD endpoints for ordinary chat projects."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any
import asyncio
import shutil
import logging
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, field_validator

from blade_agent.server.deps import get_current_user_id, get_engine, get_session_service_route_store, get_session_computer_store
from blade_agent.server.deps import get_daemon_registry, get_session_runtime_index, get_runtime_env_store, get_agent_board_store_optional
from blade_agent.host.sessions import is_daemon_backed
from blade_agent.host.container_paths import container_workspace_path
from blade_agent.server.routes.sessions import _close_session_browser_tabs
from blade_agent.server.session_service_routes import current_service_url_from_env
from blade_agent.server.session_route_proxy import _same_service

router = APIRouter(prefix="/api/chat-projects", tags=["chat-projects"])
logger = logging.getLogger(__name__)
@dataclass
class _ProjectDeleteLock:
    lock: asyncio.Lock
    users: int = 0


_PROJECT_DELETE_LOCKS: dict[str, _ProjectDeleteLock] = {}


def _validate_text(value: str, *, field: str, limit: int) -> str:
    if any((ord(char) < 32 or ord(char) == 127) and char not in "\n\r\t" for char in value):
        raise ValueError(f"{field} 含有不支持的控制字符")
    text = value.strip()
    if not text or len(text) > limit:
        raise ValueError(f"{field} 长度必须为 1-{limit} 个字符")
    return text


class ChatProjectCreate(BaseModel):
    model_config = {"extra": "forbid"}
    name: str
    instructions: str = ""

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        return _validate_text(value, field="项目名称", limit=80)

    @field_validator("instructions")
    @classmethod
    def validate_instructions(cls, value: str) -> str:
        if any((ord(char) < 32 or ord(char) == 127) and char not in "\n\r\t" for char in value):
            raise ValueError("项目指令含有不支持的控制字符")
        text = value.strip()
        if len(text) > 2000:
            raise ValueError("项目指令不能超过 2000 个字符")
        return text


class ChatProjectUpdate(BaseModel):
    model_config = {"extra": "forbid"}
    name: str | None = None
    instructions: str | None = None

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str | None) -> str | None:
        return None if value is None else _validate_text(value, field="项目名称", limit=80)

    @field_validator("instructions")
    @classmethod
    def validate_instructions(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if any((ord(char) < 32 or ord(char) == 127) and char not in "\n\r\t" for char in value):
            raise ValueError("项目指令含有不支持的控制字符")
        text = value.strip()
        if len(text) > 2000:
            raise ValueError("项目指令不能超过 2000 个字符")
        return text


def _store(engine: Any):
    return engine._chat_project_store


def _serialize(project: Any) -> dict[str, Any]:
    return {
        "id": project.id,
        "name": project.name,
        "instructions": project.instructions,
        "created_at": project.created_at,
        "updated_at": project.updated_at,
        "session_count": project.session_count,
    }


@router.get("")
def list_chat_projects(user_id: str = Depends(get_current_user_id)):
    return [_serialize(item) for item in _store(get_engine()).list(user_id)]


@router.post("")
def create_chat_project(body: ChatProjectCreate, user_id: str = Depends(get_current_user_id)):
    return _serialize(_store(get_engine()).create(user_id, body.name, body.instructions))


@router.patch("/{project_id}")
def update_chat_project(
    project_id: str,
    body: ChatProjectUpdate,
    user_id: str = Depends(get_current_user_id),
):
    if body.name is None and body.instructions is None:
        raise HTTPException(422, "至少提供 name 或 instructions")
    project = _store(get_engine()).update(
        project_id,
        user_id,
        name=body.name,
        instructions=body.instructions,
    )
    if project is None:
        raise HTTPException(404, "聊天项目不存在")
    return _serialize(project)


@router.delete("/{project_id}")
async def delete_chat_project(project_id: str, user_id: str = Depends(get_current_user_id)):
    key = f"{user_id}:{project_id}"
    entry = _PROJECT_DELETE_LOCKS.get(key)
    if entry is None:
        entry = _ProjectDeleteLock(asyncio.Lock())
        _PROJECT_DELETE_LOCKS[key] = entry
    entry.users += 1
    try:
        async with entry.lock:
            return await _delete_chat_project_locked(project_id, user_id)
    finally:
        entry.users -= 1
        if entry.users == 0 and not entry.lock.locked():
            _PROJECT_DELETE_LOCKS.pop(key, None)


async def _delete_chat_project_locked(project_id: str, user_id: str):
    engine = get_engine()
    store = _store(engine)
    if store.get(project_id, user_id) is None:
        raise HTTPException(404, "聊天项目不存在")
    sessions = engine.session_manager.index.list(user_id=user_id, chat_project_id=project_id)
    await engine.ensure_user_home_async(user_id)
    route_store = get_session_service_route_store()
    if route_store is not None:
        for session in sessions:
            target = route_store.target_for_session(session.id)
            current = current_service_url_from_env()
            if target is not None and current is not None and not _same_service(target.service_url, current):
                raise HTTPException(409, "项目中有由其他服务负责的对话，请在所属服务上删除。")
    running_ids = getattr(engine, "running_chat_session_ids", lambda: set())()
    live_ids = set(running_ids)
    if any(s.status.value in {"running", "streaming"} or s.id in live_ids for s in sessions):
        raise HTTPException(409, "项目中有对话正在运行，请先停止后再删除。")
    for session in sessions:
        workspace = engine.session_manager.default_workspace_for_session(session.id)
        if workspace is not None and workspace.is_symlink():
            raise HTTPException(409, "项目中有自定义工作文件夹，请先在会话中处理后再删除。")
    deleted_sessions = 0
    for session in sessions:
        board_store = get_agent_board_store_optional()
        container = board_store.get_by_owner_session(session.id) if board_store is not None else None
        if container is not None:
            from ._agent_board_task_runs import stop_container_board_work
            _stopped, stop_failures = await stop_container_board_work(container.id, session.id)
            if stop_failures:
                raise HTTPException(409, "项目中有任务正在运行，请先停止后再删除。")
        get_runtime_env_store().clear(session.id)
        await _close_session_browser_tabs(session.id, user_id)
        binding = get_session_runtime_index().get(session.id)
        workspace: Path | None = None
        daemon_workspace: tuple[str, str] | None = None
        if binding is not None and is_daemon_backed(binding.runtime_type) and binding.daemon_id and binding.blade_home:
            daemon_workspace = (binding.daemon_id, binding.blade_home)
            if session.workspace_path and session.workspace_path != binding.blade_home:
                raise HTTPException(409, "项目中有自定义工作文件夹，请先在会话中处理后再删除。")
        else:
            workspace = engine.session_manager.default_workspace_for_session(session.id)
            if workspace is not None and workspace.is_symlink():
                raise HTTPException(409, "默认工作文件夹不是可直接删除的普通文件夹")
            if workspace is not None and session.workspace_path and session.workspace_path != container_workspace_path(session.id):
                raise HTTPException(409, "项目中有自定义工作文件夹，请先在会话中处理后再删除。")
        try:
            get_session_computer_store().delete_by_session(session.id)
        except Exception as exc:
            raise HTTPException(502, "会话关联的远程电脑清理失败，请重试删除项目。") from exc
        staged: Path | None = None
        if workspace is not None and workspace.exists():
            staged = workspace.with_name(f".deleting-{session.id}")
            try:
                await asyncio.to_thread(workspace.rename, staged)
            except OSError as exc:
                raise HTTPException(502, "项目工作文件夹清理失败，请重试。") from exc
        try:
            deleted = await engine.delete_session_async(session.id)
        except BaseException:
            if staged is not None and workspace is not None and staged.exists():
                try:
                    await asyncio.shield(asyncio.to_thread(staged.rename, workspace))
                except Exception:
                    logger.exception("failed to restore staged workspace for %s", session.id)
            raise
        if deleted:
            deleted_sessions += 1
            if daemon_workspace is not None:
                daemon_id, daemon_path = daemon_workspace
                response = await get_daemon_registry().send_request(daemon_id, "remove_directory", {"path": daemon_path}, timeout=30)
                if not response.get("ok"):
                    raise HTTPException(502, "项目工作文件夹清理失败，请重试。")
            if workspace is not None and workspace.exists():
                try:
                    await asyncio.to_thread(shutil.rmtree, workspace)
                except OSError as exc:
                    raise HTTPException(502, "项目工作文件夹清理失败，请重试。") from exc
            if session.solution_id == "app-dev":
                from blade_agent.host.db import get_host_id
                from blade_agent.server.deps import get_agent_board_store
                try:
                    get_agent_board_store().delete_session_port_leases(host_id=get_host_id(), session_id=session.id, runtime_user_id=session.user_id)
                except Exception as exc:
                    if staged is not None and staged.exists():
                        try:
                            await asyncio.to_thread(shutil.rmtree, staged)
                        except OSError:
                            logger.exception("failed to remove staged workspace after lease cleanup failure for %s", session.id)
                    raise HTTPException(502, "端口资源清理失败，请重试删除项目。") from exc
            try:
                from ..deps import get_search_index_runtime
                get_search_index_runtime().index.delete_session(session.id)
            except Exception as exc:
                raise HTTPException(502, "搜索索引清理失败，请重试删除项目。") from exc
        if staged is not None and staged.exists():
            try:
                await asyncio.to_thread(shutil.rmtree, staged)
            except OSError as exc:
                raise HTTPException(502, "项目工作文件夹清理失败，请重试。") from exc
    remaining = engine.session_manager.index.list(user_id=user_id, chat_project_id=project_id)
    if remaining:
        raise HTTPException(409, "项目中出现了新的对话，请重试删除。")
    if not store.delete(project_id, user_id):
        raise HTTPException(409, "项目删除未完成，请重试。")
    return {"deleted": True, "deleted_sessions": deleted_sessions}
