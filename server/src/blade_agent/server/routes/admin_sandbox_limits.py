"""Administrator-only sandbox resource limits.

Platform-wide caps on what a single sandbox may take from the host. Without a
CPU cap one runaway process inside a sandbox saturates every host core and
starves the backend, which users experience as the whole product freezing.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.host import Engine
from blade_agent.host.sandbox import SandboxResourceLimits
from blade_agent.host.sandbox.io_limits import SandboxIOLimits
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.platform_config_fanout import (
    config_apply_lock,
    publish_reload,
)
from blade_agent.server.runtime_sandbox_limits import (
    MAX_CPU_CORES,
    MAX_PIDS_LIMIT,
    MIN_CPU_CORES,
    MIN_PIDS_LIMIT,
    RuntimeSandboxLimitsStore,
    SandboxLimitsError,
)

from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/sandbox-limits", tags=["admin-sandbox-limits"])


class SandboxLimitsBody(BaseModel):
    max_active_sessions_per_user: int = Field(default=16, ge=1, strict=True, description="每用户同时执行的沙盒会话上限，等待用户回答或确认不计入")
    io_limits: SandboxIOLimits | None = Field(default=None, description="每容器设备 IO 上限；null 不管理现有规则，空 devices 显式清除")
    persistent_mem_limit: str = Field(description="单个持久沙盒的内存上限，如 8g")
    persistent_storage_size: str = Field(description="单个持久沙盒的磁盘上限，如 8G")
    temp_mem_limit: str = Field(description="单个临时沙盒的内存上限，如 768m")
    temp_storage_size: str = Field(description="单个临时沙盒的磁盘上限，如 5G")
    cpu_limit_max_cores: float = Field(description="单个沙盒最多可用的 CPU 核数")
    pids_limit: int = Field(description="单个沙盒最多可创建的进程数")

    def to_limits(self) -> SandboxResourceLimits:
        return SandboxResourceLimits(
            max_active_sessions_per_user=self.max_active_sessions_per_user,
            io_limits=self.io_limits,
            persistent_mem_limit=self.persistent_mem_limit,
            persistent_storage_size=self.persistent_storage_size,
            temp_mem_limit=self.temp_mem_limit,
            temp_storage_size=self.temp_storage_size,
            cpu_limit_max_cores=self.cpu_limit_max_cores,
            pids_limit=self.pids_limit,
        )


class SandboxLimitsResponse(SandboxLimitsBody):
    #: 界面上给管理员看的可填区间，避免"填了才知道超范围"。
    cpu_cores_range: tuple[float, float] = (MIN_CPU_CORES, MAX_CPU_CORES)
    pids_range: tuple[int, int] = (MIN_PIDS_LIMIT, MAX_PIDS_LIMIT)

    @classmethod
    def of(cls, limits: SandboxResourceLimits) -> "SandboxLimitsResponse":
        return cls(
            max_active_sessions_per_user=limits.max_active_sessions_per_user,
            io_limits=limits.io_limits,
            persistent_mem_limit=limits.persistent_mem_limit,
            persistent_storage_size=limits.persistent_storage_size,
            temp_mem_limit=limits.temp_mem_limit,
            temp_storage_size=limits.temp_storage_size,
            cpu_limit_max_cores=limits.cpu_limit_max_cores,
            pids_limit=limits.pids_limit,
        )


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
    # 和收到的重载共用一把锁：本进程里所有会改动这类配置的路径都要拿它，
    # 否则一个还在进行中的重载可能把旧值装在这次保存之后（见 config_apply_lock）。
    try:
        with config_apply_lock("sandbox_limits"):
            saved = store.save_limits(
                body.to_limits(), preserve_io="io_limits" not in body.model_fields_set
            )
            # 存盘之后立刻装进引擎：新建的沙盒马上按新值来，已经在跑的持久容器
            # 下次复用时由 _ensure_persistent_resource_limits 补齐，管理员不需要
            # 重启后端。
            engine.apply_sandbox_limits(saved)
    except SandboxLimitsError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    # 多 worker 下其余进程仍按旧上限建沙盒，见 #1645。投递放在锁外。
    publish_reload("sandbox_limits")
    return SandboxLimitsResponse.of(saved)
