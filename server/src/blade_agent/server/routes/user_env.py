"""Validation shared by the environment-bucket routes.

The user-facing bucket routes are served by the Go gateway; see
``go_schema.user_settings_router`` for their declarations, and
``ba/internal/server/user_env.go`` for the implementation that has to keep
producing these same messages. This module stays because
``routes/admin_env.py`` — the platform-level buckets, which belong to the admin
stage — still validates through it.
"""

from __future__ import annotations

import re

from fastapi import HTTPException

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
