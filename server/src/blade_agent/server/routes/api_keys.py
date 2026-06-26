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

from datetime import datetime, timezone

from blade_auth_client import CasdoorClaims
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from blade_agent.server import deps
from blade_agent.server.auth_setup import get_auth
from blade_agent.server.api_keys import (
    ApiKeyAlreadyExists,
    ApiKeyNotFound,
    ApiKeyQuotaExceeded,
    ApiKeyRecord,
    ApiKeyStore,
)
from blade_agent.server.auth import AuthenticatedUser

router = APIRouter(prefix="/api/user/api-keys", tags=["api-keys"])


class ApiKeyPublic(BaseModel):
    id: str
    name: str
    masked: str
    plaintext: str | None
    created_at: datetime
    last_used_at: datetime | None
    # 只读行（如经 bo 经纪人下发的 GIT_ACCESS_TOKEN）：前端不给改名/撤销，只给复制。
    readonly: bool = False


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
    items = [_to_public(item) for item in store.list_active(user_id)]
    # GIT_ACCESS_TOKEN：经 bo 经纪人按 OAuth sub 取该用户的 Gitea PAT，作只读行展示。
    # 与沙盒里注入的 GIT_ACCESS_TOKEN 同源（deps.compose_blade_cli_env）。未配 bo /
    # 被禁用 → get_gitea_pat 返回 None，不展示。插到"系统自动创建"那条下方。
    git_pat = deps.get_gitea_pat(user_id, blocking=True)
    if git_pat:
        anchor = next((i for i, k in enumerate(items) if k.name == "系统自动创建"), -1)
        created = items[anchor].created_at if anchor >= 0 else datetime.now(timezone.utc)
        items.insert(
            anchor + 1,
            ApiKeyPublic(
                id="gitea-pat",
                name="GIT_ACCESS_TOKEN",
                masked=f"{git_pat[:6]}…{git_pat[-4:]}" if len(git_pat) > 12 else "…",
                plaintext=git_pat,
                created_at=created,
                last_used_at=None,
                readonly=True,
            ),
        )
    return items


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
    current_auth: AuthenticatedUser = Depends(deps.get_current_auth),
    store: ApiKeyStore = Depends(deps.get_api_key_store),
) -> ApiKeyCreateResponse:
    try:
        auth = get_auth()
        user_id = current_auth.user_id
        user_db = deps.get_user_db()
        user = user_db.get_by_id(user_id)
        if user is None:
            raise HTTPException(status_code=401, detail="Unauthorized")
        casdoor_sub = user_db.get_casdoor_subject_for_user(user_id)
        if current_auth.claims:
            raw_sub = current_auth.claims.get("sub")
            if isinstance(raw_sub, str) and raw_sub and raw_sub != user_id:
                casdoor_sub = raw_sub
        if not casdoor_sub:
            raise HTTPException(
                status_code=409,
                detail="Casdoor account binding is required to issue an API key",
            )
        claims = CasdoorClaims(
            sub=casdoor_sub,
            preferred_username=user.username,
            picture=user.avatar_url,
        )
        is_mock = bool(auth.config.oauth.mock)
        if is_mock and store.list_active(user_id):
            raise ApiKeyAlreadyExists(
                "Mock User 模式下每个用户只有一个固定 API Key，请使用列表中的已有 Key"
            )
        if is_mock:
            plaintext = auth.issue_personal_access_token(claims, name=body.name)
        else:
            plaintext, _ = deps._issue_blade_oauth_pat(  # noqa: SLF001 - same server package
                bearer_token=current_auth.token or "",
                name=body.name,
            )
        record, plaintext = store.create_with_plaintext(
            user_id,
            body.name,
            plaintext,
            restore_revoked=is_mock,
            restore_revoked_by_user=is_mock,
        )
    except ApiKeyAlreadyExists as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ApiKeyQuotaExceeded as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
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
