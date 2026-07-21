"""Health check routes."""

from __future__ import annotations

import os
import resource
import threading

from fastapi import APIRouter

from blade_agent.host.sandbox.docker import get_docker_client_stats
from blade_agent.server.sdk_version import version_payload

router = APIRouter(tags=["health"])


@router.get("/api/version")
def get_version() -> dict[str, str]:
    """SDK 建立连接前查询的版本接口（无需鉴权）。

    SDK 用 `version` 判断该 Server 是否支持新协议，用 `min_sdk` 判断自身是否需要升级。
    """
    return version_payload()


@router.get("/api/health")
def get_health() -> dict[str, str]:
    return {
        "status": "ok",
        "service": "blade-agent",
        "sdk_auth_version": "1",
    }


@router.get("/healthz")
def get_healthz() -> dict[str, str]:
    return {"status": "ok"}


@router.get("/api/health/docker-client-stats")
def get_health_docker_client_stats() -> dict[str, object]:
    return {
        "docker_client_stats": get_docker_client_stats(),
    }


@router.get("/api/health/runtime")
def get_health_runtime() -> dict[str, object]:
    soft_limit, hard_limit = resource.getrlimit(resource.RLIMIT_NOFILE)
    fd_count: int | None = None
    fd_dir = "/dev/fd" if os.path.isdir("/dev/fd") else "/proc/self/fd"
    try:
        fd_count = len(os.listdir(fd_dir))
    except OSError:
        fd_count = None
    return {
        "pid": os.getpid(),
        "ppid": os.getppid(),
        "fd_count": fd_count,
        "fd_dir": fd_dir,
        "fd_limit": {
            "soft": soft_limit,
            "hard": hard_limit,
        },
        "thread_count": threading.active_count(),
    }
