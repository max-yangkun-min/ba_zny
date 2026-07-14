"""Platform-wide environment variable bucket.

Stored in ``user_env_bucket`` under the sentinel ``user_id = "__platform__"``.
Applied to every session at the lowest priority — any user-level config
(global bucket, per-skill bucket, runtime_env) overrides values with the same
key. Only admins can read or write it.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from blade_agent.server import deps
from blade_agent.server.auth import (
    PLATFORM_USER_ID,
    AuthenticatedUser,
    UserDB,
    is_platform_admin_claims,
)

from .user_env import _validate_env

router = APIRouter(prefix="/api/admin/env", tags=["admin-env"])

# 平台 env 的只读视图，所有登录用户可读。和 admin 路由放一起，避免新建文件。
readonly_router = APIRouter(prefix="/api/env", tags=["env"])


def _require_admin(
    auth: AuthenticatedUser = Depends(deps.get_current_auth),
    user_db: UserDB = Depends(deps.get_user_db),
) -> AuthenticatedUser:
    email = ""
    if isinstance(auth.claims, dict):
        email = str(auth.claims.get("email") or "")
    if not user_db.ensure_admin_from_env_or_bootstrap(
        auth.user_id,
        email=email,
        platform_admin=is_platform_admin_claims(auth.claims),
    ):
        raise HTTPException(status_code=403, detail="需要管理员权限")
    return auth


class PlatformEnvBucket(BaseModel):
    env: dict[str, str]


class SetPlatformEnvBucketRequest(BaseModel):
    env: dict[str, str]


@router.get("/global")
def read_platform_env_global(
    _: AuthenticatedUser = Depends(_require_admin),
    user_db: UserDB = Depends(deps.get_user_db),
) -> PlatformEnvBucket:
    return PlatformEnvBucket(env=user_db.get_env_bucket(PLATFORM_USER_ID, "global"))


@router.put("/global")
def write_platform_env_global(
    body: SetPlatformEnvBucketRequest,
    _: AuthenticatedUser = Depends(_require_admin),
    user_db: UserDB = Depends(deps.get_user_db),
) -> PlatformEnvBucket:
    _validate_env(body.env)
    user_db.set_env_bucket(PLATFORM_USER_ID, "global", body.env)
    return PlatformEnvBucket(env=body.env)


@router.delete("/global")
def delete_platform_env_global(
    _: AuthenticatedUser = Depends(_require_admin),
    user_db: UserDB = Depends(deps.get_user_db),
) -> dict[str, str]:
    user_db.set_env_bucket(PLATFORM_USER_ID, "global", {})
    return {"bucket": "global", "status": "cleared"}


@readonly_router.get("/platform")
def read_platform_env_for_user(
    _: AuthenticatedUser = Depends(deps.get_current_auth),
    user_db: UserDB = Depends(deps.get_user_db),
) -> PlatformEnvBucket:
    """所有登录用户可读的平台 env 视图。

    Why: 普通用户在「我的」面板上方需要看到平台默认值，才能理解自己同名 key 的
    覆盖关系。值是明文——沙盒里用户本来就能 ``echo $X`` 读到，藏不住；admin 在
    写入时已经被警告"所有用户可读"。
    """
    return PlatformEnvBucket(env=user_db.get_env_bucket(PLATFORM_USER_ID, "global"))
