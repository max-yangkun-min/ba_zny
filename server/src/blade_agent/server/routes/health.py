"""Health check routes."""

from __future__ import annotations

import os
import threading
from types import ModuleType

try:
    import resource
except ModuleNotFoundError:
    resource = None

from fastapi import APIRouter

from blade_agent.host.sandbox.docker import get_docker_client_stats
from blade_agent.server.sdk_version import version_payload

router = APIRouter(tags=["health"])


def _get_fd_limit(resource_module: ModuleType | None = resource) -> dict[str, int] | None:
    if resource_module is None:
        return None
    soft_limit, hard_limit = resource_module.getrlimit(resource_module.RLIMIT_NOFILE)
    return {
        "soft": soft_limit,
        "hard": hard_limit,
    }


@router.get("/api/version")
def get_version() -> dict[str, str]:
    """返回 Git Tag 注入的镜像版本与 1.1.1 SDK 断点（无需鉴权）。"""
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
        "fd_limit": _get_fd_limit(),
        "thread_count": threading.active_count(),
    }
