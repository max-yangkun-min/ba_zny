"""Sandbox configuration and operation results shared by BSS clients and business services."""

from __future__ import annotations
from dataclasses import dataclass


@dataclass(frozen=True)
class SessionConcurrencyLimits:
    """BA-owned execution admission; container resource policy belongs to BSS."""

    max_active_sessions_per_user: int = 16


class SandboxError(Exception):
    """沙盒错误基类。"""


class SandboxCreateError(SandboxError):
    """容器创建失败。"""


class SandboxCommError(SandboxError):
    """沙盒执行通道通信失败。"""


@dataclass(frozen=True, slots=True)
class ResetResult:
    success: bool
    removed_containers: int = 0
    removed_volume: bool = False
    cleared_memo: int = 0
    error_msg: str | None = None
    failed_container: str | None = None


@dataclass(frozen=True, slots=True)
class UpgradeResult:
    success: bool
    target_version: str | None = None
    previous_version: str | None = None
    removed_containers: int = 0
    removed_volume: bool = False
    cleared_memo: int = 0
    error_msg: str | None = None
    failed_container: str | None = None


@dataclass(frozen=True, slots=True)
class RestartResult:
    success: bool
    removed_containers: int = 0
    cleared_memo: int = 0
    error_msg: str | None = None
    failed_container: str | None = None
