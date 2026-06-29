"""User-configured environment variable buckets.

Buckets are keyed by name: ``global`` applies to all tools, ``<skill_id>`` applies
only when that skill runs. Values are injected into sandbox processes at tool-call
time and are never exposed to the LLM.
"""

from __future__ import annotations

import re

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser, UserDB

router = APIRouter(prefix="/api/user/env-buckets", tags=["user-env"])

# 环境变量名必须是合法 shell 标识符，否则在子进程 env 构造时会被忽略或报错。
_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_MAX_ENTRIES = 100
_MAX_NAME_LEN = 128
_MAX_VALUE_LEN = 8192


def _validate_env(env: dict[str, str]) -> None:
    if len(env) > _MAX_ENTRIES:
        raise HTTPException(status_code=422, detail=f"env 条目数不能超过 {_MAX_ENTRIES}")
    for name, value in env.items():
        if len(name) > _MAX_NAME_LEN:
            raise HTTPException(
                status_code=422,
                detail=f"环境变量名超过 {_MAX_NAME_LEN} 字符上限",
            )
        if not _ENV_NAME_RE.match(name):
            raise HTTPException(
                status_code=422,
                detail=f"非法环境变量名: {name!r}（须以字母或下划线开头，仅含字母、数字、下划线）",
            )
        if len(value) > _MAX_VALUE_LEN:
            raise HTTPException(
                status_code=422,
                detail=f"环境变量 {name} 的值超过 {_MAX_VALUE_LEN} 字符上限",
            )
        if "\x00" in value:
            raise HTTPException(
                status_code=422,
                detail=f"环境变量 {name} 的值不能包含 NUL 字节",
            )


class EnvBucket(BaseModel):
    bucket: str
    env: dict[str, str]


class SetEnvBucketRequest(BaseModel):
    env: dict[str, str]


@router.get("")
def list_env_buckets(
    current_auth: AuthenticatedUser = Depends(deps.get_current_auth),
    user_db: UserDB = Depends(deps.get_user_db),
) -> list[EnvBucket]:
    user_id = current_auth.user_id
    deps.sync_gitea_env_bucket(user_id, blocking=True, bearer_token=current_auth.token)
    buckets = user_db.list_env_buckets(user_id)
    return [EnvBucket(bucket=name, env=env) for name, env in buckets.items()]


@router.get("/{bucket:path}")
def get_env_bucket(
    bucket: str,
    current_auth: AuthenticatedUser = Depends(deps.get_current_auth),
    user_db: UserDB = Depends(deps.get_user_db),
) -> EnvBucket:
    user_id = current_auth.user_id
    if bucket == "global":
        deps.sync_gitea_env_bucket(user_id, blocking=True, bearer_token=current_auth.token)
    return EnvBucket(bucket=bucket, env=user_db.get_env_bucket(user_id, bucket))


@router.put("/{bucket:path}")
def set_env_bucket(
    bucket: str,
    body: SetEnvBucketRequest,
    user_id: str = Depends(deps.get_current_user_id),
    user_db: UserDB = Depends(deps.get_user_db),
) -> EnvBucket:
    _validate_env(body.env)
    user_db.set_env_bucket(user_id, bucket, body.env)
    return EnvBucket(bucket=bucket, env=body.env)


@router.delete("/{bucket:path}")
def delete_env_bucket(
    bucket: str,
    user_id: str = Depends(deps.get_current_user_id),
    user_db: UserDB = Depends(deps.get_user_db),
) -> dict[str, str]:
    user_db.delete_env_bucket(user_id, bucket)
    return {"bucket": bucket, "status": "deleted"}
