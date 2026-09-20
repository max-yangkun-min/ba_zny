"""Persist the administrator's sandbox resource limits.

Stored as one JSON blob under the sentinel ``user_id = "__platform__"``, the
same place the runtime model settings live. Limits are platform-wide: they cap
what any single sandbox can take from the host, so every user's sandbox is
capped by the same numbers.
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import replace

from blade_agent.host.sandbox import SandboxResourceLimits
from blade_agent.host.sandbox.io_limits import SandboxIOLimits

from .auth import PLATFORM_USER_ID, UserDB

logger = logging.getLogger(__name__)

RUNTIME_SANDBOX_LIMITS_KEY = "sandbox.resource_limits"

# Docker 的内存/磁盘写法：一个正数加可选单位，如 8g / 768m / 8G。
_SIZE_PATTERN = re.compile(r"^\d+(\.\d+)?\s*[bkmgt]?$", re.IGNORECASE)

#: 单沙盒 CPU 上限的可配区间。低于 1 核会让沙盒里的构建慢到不可用；高于 64 核
#: 没有实际意义，宿主核数的一半仍会二次压制（见 SandboxConfig.cpu_limit_ratio）。
MIN_CPU_CORES = 1.0
MAX_CPU_CORES = 64.0

#: PID 上限区间。太低连一次 pnpm install 都跑不完，太高等于没限制。
MIN_PIDS_LIMIT = 128
MAX_PIDS_LIMIT = 16384


class SandboxLimitsError(ValueError):
    """管理员提交的限制值不合法。"""


def validate_size(value: str, field_label: str) -> str:
    text = str(value).strip()
    if not _SIZE_PATTERN.match(text):
        raise SandboxLimitsError(f"{field_label}格式不对，应形如 8g、768m、8G")
    return text


def validate_limits(limits: SandboxResourceLimits) -> SandboxResourceLimits:
    """校验并归一化管理员提交的限制值。

    越界直接报错而不是悄悄裁剪：管理员填了 0.1 核却看到界面显示 1 核，会以为自己
    改错了地方。
    """
    if type(limits.max_active_sessions_per_user) is not int or limits.max_active_sessions_per_user < 1:
        raise SandboxLimitsError("每用户同时执行的会话上限必须为正整数")
    if not MIN_CPU_CORES <= limits.cpu_limit_max_cores <= MAX_CPU_CORES:
        raise SandboxLimitsError(
            f"CPU 上限要在 {MIN_CPU_CORES:g} 到 {MAX_CPU_CORES:g} 核之间"
        )
    if not MIN_PIDS_LIMIT <= limits.pids_limit <= MAX_PIDS_LIMIT:
        raise SandboxLimitsError(
            f"进程数上限要在 {MIN_PIDS_LIMIT} 到 {MAX_PIDS_LIMIT} 之间"
        )
    return SandboxResourceLimits(
        max_active_sessions_per_user=limits.max_active_sessions_per_user,
        io_limits=limits.io_limits,
        persistent_mem_limit=validate_size(
            limits.persistent_mem_limit, "持久沙盒内存上限"
        ),
        persistent_storage_size=validate_size(
            limits.persistent_storage_size, "持久沙盒磁盘上限"
        ),
        temp_mem_limit=validate_size(limits.temp_mem_limit, "临时沙盒内存上限"),
        temp_storage_size=validate_size(limits.temp_storage_size, "临时沙盒磁盘上限"),
        cpu_limit_max_cores=float(limits.cpu_limit_max_cores),
        pids_limit=int(limits.pids_limit),
    )


class RuntimeSandboxLimitsStore:
    """Persist the administrator's sandbox resource limits."""

    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db

    def load_io_limits(self) -> SandboxIOLimits | None:
        return self.load_limits().io_limits

    def load_limits(self) -> SandboxResourceLimits:
        """读取已保存的限制；没配过或存的内容坏了都回落到内置默认值。

        坏数据回落而不是抛错：这个值在每次创建沙盒的路径上，读失败不能让所有会话
        起不来。
        """
        raw = self._user_db.get_preference(PLATFORM_USER_ID, RUNTIME_SANDBOX_LIMITS_KEY)
        return self._parse_limits(raw)

    @staticmethod
    def _parse_limits(raw: str | None) -> SandboxResourceLimits:
        if raw is None:
            return SandboxResourceLimits()
        try:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("saved sandbox limits must be an object")
            defaults = SandboxResourceLimits()
            return validate_limits(
                SandboxResourceLimits(
                    max_active_sessions_per_user=parsed.get("max_active_sessions_per_user", defaults.max_active_sessions_per_user),
                    io_limits=(
                        SandboxIOLimits.model_validate(parsed["io_limits"])
                        if parsed.get("io_limits") is not None
                        else None
                    ),
                    persistent_mem_limit=str(
                        parsed.get(
                            "persistent_mem_limit", defaults.persistent_mem_limit
                        )
                    ),
                    persistent_storage_size=str(
                        parsed.get(
                            "persistent_storage_size", defaults.persistent_storage_size
                        )
                    ),
                    temp_mem_limit=str(
                        parsed.get("temp_mem_limit", defaults.temp_mem_limit)
                    ),
                    temp_storage_size=str(
                        parsed.get("temp_storage_size", defaults.temp_storage_size)
                    ),
                    cpu_limit_max_cores=float(
                        parsed.get("cpu_limit_max_cores", defaults.cpu_limit_max_cores)
                    ),
                    pids_limit=int(parsed.get("pids_limit", defaults.pids_limit)),
                )
            )
        except (TypeError, ValueError, json.JSONDecodeError):
            logger.warning("已保存的沙盒资源限制不合法，回落到默认值")
            return SandboxResourceLimits()

    def save_limits(
        self, limits: SandboxResourceLimits, *, preserve_io: bool = False
    ) -> SandboxResourceLimits:
        validated = validate_limits(limits)
        if preserve_io:
            for _ in range(8):
                raw = self._user_db.get_preference(
                    PLATFORM_USER_ID, RUNTIME_SANDBOX_LIMITS_KEY
                )
                merged = replace(validated, io_limits=self._parse_limits(raw).io_limits)
                if self._user_db.compare_and_set_preference(
                    PLATFORM_USER_ID,
                    RUNTIME_SANDBOX_LIMITS_KEY,
                    raw,
                    self._serialize(merged),
                ):
                    return merged
            raise SandboxLimitsError("沙盒设置正被其他管理员更新，请重新保存")
        self._user_db.set_preference(
            PLATFORM_USER_ID,
            RUNTIME_SANDBOX_LIMITS_KEY,
            self._serialize(validated),
        )
        return validated

    @staticmethod
    def _serialize(validated: SandboxResourceLimits) -> str:
        return json.dumps(
            {
                "max_active_sessions_per_user": validated.max_active_sessions_per_user,
                "io_limits": (
                    validated.io_limits.model_dump(mode="json")
                    if validated.io_limits is not None
                    else None
                ),
                "persistent_mem_limit": validated.persistent_mem_limit,
                "persistent_storage_size": validated.persistent_storage_size,
                "temp_mem_limit": validated.temp_mem_limit,
                "temp_storage_size": validated.temp_storage_size,
                "cpu_limit_max_cores": validated.cpu_limit_max_cores,
                "pids_limit": validated.pids_limit,
            },
            ensure_ascii=False,
        )
