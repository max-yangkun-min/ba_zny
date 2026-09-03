"""CRUD endpoints for ordinary chat projects."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, field_validator

from blade_agent.server.deps import get_current_user_id, get_engine

router = APIRouter(prefix="/api/chat-projects", tags=["chat-projects"])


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

