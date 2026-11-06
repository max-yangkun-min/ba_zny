"""Administrator-only BA session concurrency limits.

Container CPU, memory, storage, PID and device IO policy is owned by BSS.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator

from blade_agent.host.sandbox import SessionConcurrencyLimits
from blade_agent.server import deps
from blade_agent.server.auth import PLATFORM_USER_ID, AuthenticatedUser
from blade_agent.server.platform_config_fanout import config_apply_lock, publish_reload
from blade_agent.server.runtime_sandbox_limits import (
    RuntimeSandboxLimitsStore,
    SandboxLimitsError,
)

from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/sandbox-limits", tags=["admin-session-limits"])


class SandboxLimitsBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    max_active_sessions_per_user: int = Field(
        ge=1,
        strict=True,
        description="每用户同时执行的会话上限，等待用户回答或确认不计入",
    )

    @model_validator(mode="before")
    @classmethod
    def reject_container_limits(cls, value: object) -> object:
        retired = {
            "io_limits",
            "persistent_mem_limit",
            "persistent_storage_size",
            "temp_mem_limit",
            "temp_storage_size",
            "cpu_limit_max_cores",
            "pids_limit",
        }
        if isinstance(value, dict) and retired.intersection(value):
            raise ValueError("容器资源由 BSS 统一管理；此接口仅设置每用户会话并发数")
        return value


class SandboxLimitsResponse(BaseModel):
    max_active_sessions_per_user: int

    @classmethod
    def of(cls, limits: SessionConcurrencyLimits) -> "SandboxLimitsResponse":
        return cls(max_active_sessions_per_user=limits.max_active_sessions_per_user)


@router.get("")
def read_sandbox_limits(
    _: AuthenticatedUser = Depends(_require_admin),
    store: RuntimeSandboxLimitsStore = Depends(deps.get_runtime_sandbox_limits_store),
) -> SandboxLimitsResponse:
    return SandboxLimitsResponse.of(store.load_limits())


class UserSandboxLimitsBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # null clears the override and lets the platform value apply again.
    max_active_sessions_per_user: int | None = Field(
        default=None,
        ge=1,
        strict=True,
        description="该用户的同时执行会话上限；传 null 清除覆盖，回落到全局设置",
    )


class UserSandboxLimitsResponse(BaseModel):
    user_id: str
    max_active_sessions_per_user: int | None
    # The value actually enforced for this user, after the platform fallback.
    effective_max_active_sessions_per_user: int


def _reject_platform_user(user_id: str) -> str:
    """Guard the user-scoped routes against the administrator row.

    The platform row lives under the same preference key, so accepting this id
    would let a per-user write replace the administrator setting and drop the
    retired fields that ``save_limits`` deliberately keeps.
    """
    if user_id == PLATFORM_USER_ID:
        raise HTTPException(
            status_code=400, detail="该标识为平台配置，请使用全局会话并发接口"
        )
    return user_id


@router.get("/users/{user_id}")
def read_user_sandbox_limits(
    user_id: str = Depends(_reject_platform_user),
    _: AuthenticatedUser = Depends(_require_admin),
    store: RuntimeSandboxLimitsStore = Depends(deps.get_runtime_sandbox_limits_store),
) -> UserSandboxLimitsResponse:
    override = store.load_user_limit(user_id)
    platform = store.load_limits().max_active_sessions_per_user
    return UserSandboxLimitsResponse(
        user_id=user_id,
        max_active_sessions_per_user=override,
        effective_max_active_sessions_per_user=(
            platform if override is None else override
        ),
    )


@router.put("/users/{user_id}")
def write_user_sandbox_limits(
    body: UserSandboxLimitsBody,
    user_id: str = Depends(_reject_platform_user),
    _: AuthenticatedUser = Depends(_require_admin),
    store: RuntimeSandboxLimitsStore = Depends(deps.get_runtime_sandbox_limits_store),
) -> UserSandboxLimitsResponse:
    try:
        override = store.save_user_limit(user_id, body.max_active_sessions_per_user)
    except SandboxLimitsError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    platform = store.load_limits().max_active_sessions_per_user
    # The runner rereads the limit on each admission, so publishing a reload
    # only refreshes in-process copies; it is not what makes the value take effect.
    publish_reload("sandbox_limits")
    return UserSandboxLimitsResponse(
        user_id=user_id,
        max_active_sessions_per_user=override,
        effective_max_active_sessions_per_user=(
            platform if override is None else override
        ),
    )


@router.put("")
def write_sandbox_limits(
    body: SandboxLimitsBody,
    _: AuthenticatedUser = Depends(_require_admin),
    store: RuntimeSandboxLimitsStore = Depends(deps.get_runtime_sandbox_limits_store),
) -> SandboxLimitsResponse:
    try:
        with config_apply_lock("sandbox_limits"):
            saved = store.save_limits(
                SessionConcurrencyLimits(body.max_active_sessions_per_user)
            )
    except SandboxLimitsError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    publish_reload("sandbox_limits")
    return SandboxLimitsResponse.of(saved)
