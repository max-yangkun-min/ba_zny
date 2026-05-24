"""REST routes for personal API keys.

合法方法：

- ``GET    /api/user/api-keys/``           列出当前用户全部活跃 key（含 plaintext）
- ``GET    /api/user/api-keys/{key_id}``  获取单条 key（含 plaintext）
- ``POST   /api/user/api-keys/``           创建新 key
- ``PATCH  /api/user/api-keys/{key_id}``  重命名
- ``DELETE /api/user/api-keys/{key_id}``  撤销

list/get/create 的响应体都包含 ``plaintext`` 字段（完整 key 原文）。本产品无高安
全要求，用户可随时回看原文；中间层日志仍应避免打响应体（默认 access log 不打）。
存量行 plaintext 为 NULL（旧 hash-only 模式遗留），前端需展示"原文不可用，请重新生成"。
"""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from blade_agent.server import deps
from blade_agent.server.api_keys import (
    ApiKeyNotFound,
    ApiKeyQuotaExceeded,
    ApiKeyRecord,
    ApiKeyStore,
)

router = APIRouter(prefix="/api/user/api-keys", tags=["api-keys"])


class ApiKeyPublic(BaseModel):
    id: str
    name: str
    masked: str
    plaintext: str | None
    created_at: datetime
    last_used_at: datetime | None


class ApiKeyCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=50)


class ApiKeyCreateResponse(BaseModel):
    key: ApiKeyPublic
    plaintext: str


class ApiKeyRenameRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=50)


def _to_public(record: ApiKeyRecord) -> ApiKeyPublic:
    return ApiKeyPublic(
        id=record.id,
        name=record.name,
        masked=record.masked,
        plaintext=record.plaintext,
        created_at=record.created_at,
        last_used_at=record.last_used_at,
    )


@router.get("/", response_model=list[ApiKeyPublic])
def list_api_keys(
    user_id: str = Depends(deps.get_current_user_id),
    store: ApiKeyStore = Depends(deps.get_api_key_store),
) -> list[ApiKeyPublic]:
    return [_to_public(item) for item in store.list_active(user_id)]


@router.get("/{key_id}", response_model=ApiKeyPublic)
def get_api_key(
    key_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: ApiKeyStore = Depends(deps.get_api_key_store),
) -> ApiKeyPublic:
    try:
        record = store.get_active(user_id, key_id)
    except ApiKeyNotFound as exc:
        raise HTTPException(status_code=404, detail="api key not found") from exc
    return _to_public(record)


@router.post(
    "/",
    response_model=ApiKeyCreateResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_api_key(
    body: ApiKeyCreateRequest,
    user_id: str = Depends(deps.get_current_user_id),
    store: ApiKeyStore = Depends(deps.get_api_key_store),
) -> ApiKeyCreateResponse:
    try:
        record, plaintext = store.create(user_id, body.name)
    except ApiKeyQuotaExceeded as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    # 注意：plaintext 仅在响应体中返回一次，禁止打日志
    return ApiKeyCreateResponse(key=_to_public(record), plaintext=plaintext)


@router.patch("/{key_id}", response_model=ApiKeyPublic)
def rename_api_key(
    key_id: str,
    body: ApiKeyRenameRequest,
    user_id: str = Depends(deps.get_current_user_id),
    store: ApiKeyStore = Depends(deps.get_api_key_store),
) -> ApiKeyPublic:
    try:
        record = store.rename(user_id, key_id, body.name)
    except ApiKeyNotFound as exc:
        raise HTTPException(status_code=404, detail="api key not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _to_public(record)


@router.delete("/{key_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_api_key(
    key_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: ApiKeyStore = Depends(deps.get_api_key_store),
) -> None:
    try:
        store.revoke(user_id, key_id)
    except ApiKeyNotFound as exc:
        raise HTTPException(status_code=404, detail="api key not found") from exc
