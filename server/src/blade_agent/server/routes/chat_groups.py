"""CRUD endpoints for ordinary chat groups."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal
import asyncio
import logging
import shutil
from pathlib import Path

from ._group_workspace_files import remove_group_workspace
from ._topic_common import (
    call_topic_store as _call,
    validate_topic_text as _validate_text,
)

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_current_user_id,
    get_current_auth,
    get_engine,
    get_user_db,
    get_session_service_route_store,
    get_session_computer_store,
)
from blade_agent.host.container_paths import container_group_workspace_path
from blade_agent.server.session_service_routes import current_service_url_from_env
from blade_agent.server.session_route_proxy import _same_service

router = APIRouter(prefix="/api/chat-groups", tags=["chat-groups"])
log = logging.getLogger(__name__)


@dataclass
class _GroupDeleteLock:
    lock: asyncio.Lock
    users: int = 0


_GROUP_DELETE_LOCKS: dict[str, _GroupDeleteLock] = {}


class ChatGroupCreate(BaseModel):
    model_config = {"extra": "forbid"}
    name: str
    instructions: str = ""
    initiator: Literal["ui", "sdk"] = "sdk"

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        return _validate_text(value, field="主题名称", limit=80)

    @field_validator("instructions")
    @classmethod
    def validate_instructions(cls, value: str) -> str:
        if any(
            (ord(char) < 32 or ord(char) == 127) and char not in "\n\r\t"
            for char in value
        ):
            raise ValueError("主题介绍含有不支持的控制字符")
        text = value.strip()
        if len(text) > 2000:
            raise ValueError("主题介绍不能超过 2000 个字符")
        return text


class ChatGroupUpdate(BaseModel):
    model_config = {"extra": "forbid"}
    name: str | None = None
    instructions: str | None = None

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str | None) -> str | None:
        return (
            None if value is None else _validate_text(value, field="主题名称", limit=80)
        )

    @field_validator("instructions")
    @classmethod
    def validate_instructions(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if any(
            (ord(char) < 32 or ord(char) == 127) and char not in "\n\r\t"
            for char in value
        ):
            raise ValueError("主题介绍含有不支持的控制字符")
        text = value.strip()
        if len(text) > 2000:
            raise ValueError("主题介绍不能超过 2000 个字符")
        return text


def _store(engine: Any):
    return engine._chat_group_store


def _serialize(group: Any) -> dict[str, Any]:
    return {
        "id": group.id,
        "name": group.name,
        "instructions": group.instructions,
        "created_at": group.created_at,
        "updated_at": group.updated_at,
        "session_count": group.session_count,
        "initiator": group.initiator,
        "workspace_path": container_group_workspace_path(group.id),
        "role": group.role,
        "member_count": group.member_count,
    }


@router.get("")
def list_chat_groups(user_id: str = Depends(get_current_user_id)):
    return [_serialize(item) for item in _store(get_engine()).list(user_id)]


@router.post("")
async def create_chat_group(
    body: ChatGroupCreate, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    await engine.ensure_user_home_async(user_id)

    def create():
        store = _store(engine)
        group = store.create(
            user_id, body.name, body.instructions, initiator=body.initiator
        )
        try:
            engine.session_manager.group_workspace(user_id, group.id).mkdir(
                parents=True, exist_ok=True
            )
        except Exception:
            store.delete(group.id, user_id)
            raise
        return _serialize(group)

    try:
        return await asyncio.to_thread(create)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.patch("/{group_id}")
def update_chat_group(
    group_id: str,
    body: ChatGroupUpdate,
    user_id: str = Depends(get_current_user_id),
):
    if body.name is None and body.instructions is None:
        raise HTTPException(422, "至少提供 name 或 instructions")
    group = _call(
        _store(get_engine()).update,
        group_id,
        user_id,
        name=body.name,
        instructions=body.instructions,
    )
    if group is None:
        raise HTTPException(404, "主题不存在")
    return _serialize(group)


@router.delete("/{group_id}")
async def delete_chat_group(
    group_id: str,
    delete_workspace: bool = Query(False),
    user_id: str = Depends(get_current_user_id),
):
    key = f"{user_id}:{group_id}"
    entry = _GROUP_DELETE_LOCKS.get(key)
    if entry is None:
        entry = _GroupDeleteLock(asyncio.Lock())
        _GROUP_DELETE_LOCKS[key] = entry
    entry.users += 1
    try:
        async with entry.lock:
            pending = asyncio.create_task(
                _delete_chat_group_locked(group_id, user_id, delete_workspace)
            )
            try:
                return await asyncio.shield(pending)
            except asyncio.CancelledError:
                from blade_agent.host.resources.runtime import _drain

                await _drain(pending)
                raise
    finally:
        entry.users -= 1
        if entry.users == 0 and not entry.lock.locked():
            _GROUP_DELETE_LOCKS.pop(key, None)


async def _delete_chat_group_locked(
    group_id: str, user_id: str, delete_workspace: bool
):
    from blade_agent.server.routes.sessions import delete_session_owned

    engine = get_engine()
    store = _store(engine)
    await asyncio.to_thread(_call, store.require_topic_role, group_id, user_id, "owner")
    await asyncio.to_thread(
        _topic_asset_path, engine.session_manager.workspace, group_id
    )
    sessions = await asyncio.to_thread(
        engine.session_manager.index.list, user_id=user_id, chat_group_id=group_id
    )
    route_store = get_session_service_route_store()
    current = current_service_url_from_env()
    if route_store is not None and current is not None:
        for session in sessions:
            target = await route_store.target_for_session_async(session.id)
            if target is not None and not _same_service(target.service_url, current):
                raise HTTPException(
                    409, "主题中有由其他服务负责的对话，请在所属服务上删除。"
                )
    live_ids = set(await engine.running_chat_session_ids())
    if any(s.status.value == "running" or s.id in live_ids for s in sessions):
        raise HTTPException(409, "主题中有对话正在运行，请先停止后再删除。")
    group_workspace = None
    if delete_workspace:
        await engine.ensure_user_home_async(user_id)
        try:
            group_workspace = await asyncio.to_thread(
                engine.session_manager.group_workspace, user_id, group_id
            )
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
    deleted_sessions = 0
    for session in sessions:
        result = await delete_session_owned(
            session.id,
            # Clear the shared root only after the atomic membership check below.
            # A concurrently added member must retain its files when deletion fails.
            delete_workspace=(
                delete_workspace
                and session.workspace_path != container_group_workspace_path(group_id)
            ),
            user_id=user_id,
            expected_chat_group_id=group_id,
        )
        try:
            await asyncio.to_thread(
                get_session_computer_store().delete_by_session, session.id
            )
        except Exception as exc:
            raise HTTPException(
                502, "会话关联的远程电脑清理失败，请重试删除主题"
            ) from exc
        deleted_sessions += int(result["deleted"])
    try:
        deleted = await asyncio.to_thread(
            _call,
            store.delete,
            group_id,
            user_id,
        )
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    if not deleted:
        raise HTTPException(409, "主题删除未完成，请重试。")
    try:
        await asyncio.to_thread(
            _remove_topic_assets, engine.session_manager.workspace, group_id
        )
    except (OSError, HTTPException):
        # The committed deletion revoked membership before touching files.
        # Residual files are inaccessible through the API; do not pretend the
        # topic still exists and ask the user to repeat a completed deletion.
        log.warning(
            "主题已删除，资产目录清理失败，需人工清理: %s",
            engine.session_manager.workspace / "topics" / group_id,
            exc_info=True,
        )
    if group_workspace is not None:
        await asyncio.to_thread(
            remove_group_workspace, group_workspace, keep_root=False
        )
    return {"deleted": True, "deleted_sessions": deleted_sessions}


def _topic_asset_path(workspace: Path, group_id: str) -> Path:
    container_group_workspace_path(group_id)
    root = workspace / "topics"
    target = root / group_id
    if root.is_symlink() or target.is_symlink():
        raise HTTPException(409, "主题资产目录不能是软链接")
    return target


def _remove_topic_assets(workspace: Path, group_id: str) -> None:
    target = _topic_asset_path(workspace, group_id)
    if target.exists():
        # rmtree does not follow nested symlinks. The topic and membership have
        # committed deletion, so Go writers cannot authorize or recreate files.
        shutil.rmtree(target)


class TopicMembersCreate(BaseModel):
    model_config = {"extra": "forbid"}
    user_ids: list[str] = Field(min_length=1, max_length=100)
    role: Literal["editor", "viewer"]


class TopicMemberUpdate(BaseModel):
    model_config = {"extra": "forbid"}
    role: Literal["editor", "viewer"]


def _members(group_id: str, user_id: str) -> list[dict[str, Any]]:
    rows = _call(_store(get_engine()).list_members, group_id, user_id)
    users = get_user_db().get_by_ids([row["user_id"] for row in rows])
    result = []
    for row in rows:
        user = users.get(row["user_id"])
        result.append(
            {
                **row,
                "username": user.username if user else None,
                "display_name": (user.display_name or user.username)
                if user
                else "未知用户",
                "avatar_url": user.avatar_url if user else None,
            }
        )
    return result


@router.get("/{group_id}/members")
def list_topic_members(group_id: str, user_id: str = Depends(get_current_user_id)):
    return _members(group_id, user_id)


@router.post("/{group_id}/members")
async def add_topic_members(
    group_id: str,
    body: TopicMembersCreate,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    from .agent_board import resolve_member_ids

    store = _store(get_engine())
    await asyncio.to_thread(
        _call, store.require_topic_role, group_id, auth.user_id, "owner"
    )
    requested = list(dict.fromkeys(body.user_ids))
    resolved = await resolve_member_ids(requested, auth)
    # Do not silently discard another organization's users or accept a partial
    # invitation. Roster aliases may differ from canonical local IDs.
    if len(resolved) != len(requested):
        raise HTTPException(422, "只能邀请同组织的其他成员")
    await asyncio.to_thread(
        _call, store.add_members, group_id, auth.user_id, resolved, body.role
    )
    return await asyncio.to_thread(_members, group_id, auth.user_id)


@router.patch("/{group_id}/members/{member_id}")
def update_topic_member(
    group_id: str,
    member_id: str,
    body: TopicMemberUpdate,
    user_id: str = Depends(get_current_user_id),
):
    _call(_store(get_engine()).update_member, group_id, user_id, member_id, body.role)
    return next(
        member
        for member in _members(group_id, user_id)
        if member["user_id"] == member_id
    )


@router.delete("/{group_id}/members/{member_id}")
def remove_topic_member(
    group_id: str, member_id: str, user_id: str = Depends(get_current_user_id)
):
    _call(_store(get_engine()).remove_member, group_id, user_id, member_id)
    return {"deleted": True}


from .topic_tasks import router as tasks_router  # noqa: E402

router.include_router(tasks_router)
