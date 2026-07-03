"""System info endpoint — collects diagnostic info for bug reports."""

from __future__ import annotations

import os
import platform
import re
import sys
from importlib.metadata import version as pkg_version

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from ..deps import get_current_user_id, get_engine
from .env import _introspect_settings, _build_server_env_group, _EnvGroup

router = APIRouter(prefix="/api/system-info", tags=["system-info"])

_SENSITIVE_KEYWORDS = {"key", "secret", "token", "password", "dsn"}


def _mask(value: str) -> str:
    if not value or len(value) <= 8:
        return "***" if value else ""
    return f"{value[:4]}...{value[-4:]}"


def _is_sensitive(name: str) -> bool:
    lower = name.lower()
    return any(kw in lower for kw in _SENSITIVE_KEYWORDS)


_URL_CRED_RE = re.compile(r"(://[^:/@]+):([^@]+)@")


def _get_git_info() -> dict[str, str]:
    import subprocess

    info: dict[str, str] = {}
    try:
        root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(
            os.path.dirname(os.path.abspath(__file__))
        ))))
        result = subprocess.run(
            ["git", "rev-parse", "--short", "HEAD"],
            capture_output=True, text=True, timeout=5, cwd=root,
        )
        if result.returncode == 0:
            info["commit"] = result.stdout.strip()
        result = subprocess.run(
            ["git", "log", "-1", "--format=%ci"],
            capture_output=True, text=True, timeout=5, cwd=root,
        )
        if result.returncode == 0:
            info["commit_date"] = result.stdout.strip()
    except Exception:
        pass
    return info


def _get_package_versions() -> dict[str, str]:
    packages = [
        "blade-agent-core", "blade-agent-host", "blade-agent-server",
        "fastapi", "uvicorn", "pydantic", "litellm",
        "langchain-core", "openai",
    ]
    versions: dict[str, str] = {}
    for pkg in packages:
        try:
            versions[pkg] = pkg_version(pkg)
        except Exception:
            pass
    return versions


def _collect_startup_env() -> dict[str, str]:
    """Collect environment variables typically set at startup (pip, npm, docker, etc.)."""
    prefixes = ("PIP_", "NPM_", "NODE_", "DOCKER_", "COMPOSE_", "UV_", "PYTHONDONTWRITEBYTECODE")
    result: dict[str, str] = {}
    for key, val in sorted(os.environ.items()):
        if any(key.startswith(p) for p in prefixes) or key in (
            "PATH", "VIRTUAL_ENV", "PYTHONPATH", "HOME", "LANG", "TZ",
            "SHELL", "TERM",
        ):
            if _is_sensitive(key):
                val = _mask(val)
            else:
                val = _URL_CRED_RE.sub(r"\1:***@", val)
            result[key] = val
    return result


class SystemInfo(BaseModel):
    python_version: str
    platform: str
    architecture: str
    hostname: str
    git: dict[str, str]
    package_versions: dict[str, str]
    env_groups: list[_EnvGroup]
    startup_env: dict[str, str]


@router.get("")
def get_system_info(
    _user_id: str = Depends(get_current_user_id),
) -> SystemInfo:
    from blade_agent.host.vibe_coding import VibeCodingSettings

    engine = get_engine()

    env_groups: list[_EnvGroup] = [
        _introspect_settings(engine._config, "引擎配置"),
        _introspect_settings(VibeCodingSettings(), "Vibe Coding"),
        _build_server_env_group(),
    ]
    for group in env_groups:
        for item in group["items"]:
            val = item["value"]
            if isinstance(val, str) and "://" in val:
                item["value"] = _URL_CRED_RE.sub(r"\1:***@", val)

    return SystemInfo(
        python_version=sys.version,
        platform=f"{platform.system()} {platform.release()} ({platform.machine()})",
        architecture=platform.machine(),
        hostname=platform.node(),
        git=_get_git_info(),
        package_versions=_get_package_versions(),
        env_groups=env_groups,
        startup_env=_collect_startup_env(),
    )
