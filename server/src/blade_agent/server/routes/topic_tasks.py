"""Topic task CRUD and server-owned initial agent submission."""

from __future__ import annotations

import asyncio
from datetime import date
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator

from blade_agent.host.sessions.topic_tasks import TopicTaskStore
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_current_auth,
    get_current_user_id,
    get_engine,
    get_user_db,
)
from ._topic_common import (
    call_topic_store as _call,
    validate_topic_text as _validate_text,
)

router = APIRouter()


class TopicTaskCreate(BaseModel):
    model_config = {"extra": "forbid"}
    title: str
    description: str = Field(default="", max_length=4000)
    owner_user_id: str = Field(min_length=1)
    due_date: date | None = None
    start_agent: bool = False

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str) -> str:
        return _validate_text(value, field="任务标题", limit=200)


class TopicTaskUpdate(BaseModel):
    model_config = {"extra": "forbid"}
    title: str | None = None
    description: str | None = Field(default=None, max_length=4000)
    owner_user_id: str | None = Field(default=None, min_length=1)
    due_date: date | None = None
    status: Literal["todo", "doing", "done"] | None = None

    @field_validator("title", "description", "owner_user_id", "status")
    @classmethod
    def reject_null(cls, value):
        if value is None:
            raise ValueError("此字段不能为空")
        return value

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str) -> str:
        return _validate_text(value, field="任务标题", limit=200)


def _store() -> TopicTaskStore:
    return TopicTaskStore(get_engine().session_manager.workspace)


def _task_names(tasks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    users = get_user_db().get_by_ids(
        [task["owner_user_id"] for task in tasks if not task["owner_left"]]
    )
    for task in tasks:
        user = users.get(task["owner_user_id"])
        task["owner_display_name"] = (
            "已离开"
            if task["owner_left"]
            else ((user.display_name or user.username) if user else "未知用户")
        )
        task["owner_avatar_url"] = user.avatar_url if user else None
    return tasks


@router.get("/{group_id}/tasks")
def list_topic_tasks(group_id: str, user_id: str = Depends(get_current_user_id)):
    return _task_names(_call(_store().list, group_id, user_id))


@router.post("/{group_id}/tasks")
async def create_topic_task(
    group_id: str,
    body: TopicTaskCreate,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    # A disconnected browser must not cancel a task between persistence and
    # submission. The server owns this bounded admission operation.
    pending = asyncio.create_task(_create_topic_task(group_id, body, auth))
    pending.add_done_callback(
        lambda done: done.exception() if not done.cancelled() else None
    )
    return await asyncio.shield(pending)


async def _create_topic_task(
    group_id: str, body: TopicTaskCreate, auth: AuthenticatedUser
):
    from ._topic_task_bootstrap import start_topic_task

    store = _store()
    task = await asyncio.to_thread(
        _call, store.create, group_id, auth.user_id, **body.model_dump(mode="json")
    )
    if body.start_agent:
        try:
            await start_topic_task(task, auth, store)
        except Exception as exc:
            await asyncio.to_thread(store.reset_failed_start, group_id, task["id"])
            task.update(
                status="todo",
                session_id=None,
                can_open_session=False,
                agent_started=False,
            )
            payload = (await asyncio.to_thread(_task_names, [task]))[0]
            raise HTTPException(
                502,
                {
                    "message": "任务已添加，但助手没能开始，请稍后在对话里手动处理",
                    "task": payload,
                },
            ) from exc
    return (
        await asyncio.to_thread(
            _task_names,
            [
                await asyncio.to_thread(
                    _call, store.get, group_id, task["id"], auth.user_id
                )
            ],
        )
    )[0]


@router.patch("/{group_id}/tasks/{task_id}")
def update_topic_task(
    group_id: str,
    task_id: str,
    body: TopicTaskUpdate,
    user_id: str = Depends(get_current_user_id),
):
    return _task_names(
        [
            _call(
                _store().update,
                group_id,
                task_id,
                user_id,
                **body.model_dump(mode="json", exclude_unset=True),
            )
        ]
    )[0]


@router.delete("/{group_id}/tasks/{task_id}")
def delete_topic_task(
    group_id: str, task_id: str, user_id: str = Depends(get_current_user_id)
):
    _call(_store().delete, group_id, task_id, user_id)
    return {"deleted": True}
