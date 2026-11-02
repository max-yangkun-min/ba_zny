"""Administrator-only BA session concurrency limits.

Container CPU, memory, storage, PID and device IO policy is owned by BSS.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator

from blade_agent.host import Engine
from blade_agent.host.sandbox import SessionConcurrencyLimits
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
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


@router.put("")
def write_sandbox_limits(
    body: SandboxLimitsBody,
    _: AuthenticatedUser = Depends(_require_admin),
    store: RuntimeSandboxLimitsStore = Depends(deps.get_runtime_sandbox_limits_store),
    engine: Engine = Depends(deps.get_engine),
) -> SandboxLimitsResponse:
    try:
        with config_apply_lock("sandbox_limits"):
            saved = store.save_limits(
                SessionConcurrencyLimits(body.max_active_sessions_per_user)
            )
            engine.apply_session_concurrency_limits(saved)
    except SandboxLimitsError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    publish_reload("sandbox_limits")
    return SandboxLimitsResponse.of(saved)
