"""Sandbox helpers for skill tool discovery and invocation."""

from __future__ import annotations

import asyncio
import hashlib
import logging
from pathlib import Path
from typing import TYPE_CHECKING, Any


from .file_ops import scrub_host_path

if TYPE_CHECKING:
    from ..execution.local import LocalExecutionRuntime
    from ..skills import SkillMeta

logger = logging.getLogger(__name__)


def scrub_sandbox_error(
    message: str,
    session_workspace: Path,
    rt: LocalExecutionRuntime | None,
) -> str:
    if rt is None or not rt.sandbox.supports_deps_install():
        return message
    return scrub_host_path(message, str(session_workspace))


def deps_cache_key(
    source_root: str,
    skill_dir: Path,
    requirements_path: Path,
    pyproject_path: Path,
) -> str:
    """Generate a cache key that includes dependency manifest content hash."""
    h = hashlib.md5()
    h.update(f"{source_root}:{skill_dir.resolve()}".encode())
    for dep_file in (requirements_path, pyproject_path):
        if dep_file.exists():
            h.update(dep_file.read_bytes())
    return f"{source_root}:{skill_dir.name}:{h.hexdigest()[:12]}"


async def install_skill_deps(
    meta: SkillMeta,
    skill_dir: Path,
    rt: LocalExecutionRuntime | None,
) -> None:
    """Docker 模式下，在 skill 执行前安装依赖。"""
    if rt is None:
        return
    sandbox = rt.sandbox
    if not sandbox.supports_deps_install():
        return

    source_root, container_skill_dir = rt.container_skill_location(skill_dir)
    requirements_path = skill_dir / "requirements.txt"
    pyproject_path = skill_dir / "pyproject.toml"
    cache_key = await asyncio.to_thread(
        deps_cache_key, source_root, skill_dir, requirements_path, pyproject_path
    )

    kwargs: dict[str, Any] = {
        "cache_key": cache_key,
        "sandbox_type": meta.sandbox_type,
    }
    if requirements_path.exists():
        kwargs["requirements_path"] = f"{container_skill_dir}/requirements.txt"
    if pyproject_path.exists():
        kwargs["pyproject_path"] = f"{container_skill_dir}/pyproject.toml"
    if "requirements_path" not in kwargs and "pyproject_path" not in kwargs:
        return

    logger.debug(
        "安装 skill 依赖: skill=%s, sandbox_type=%s, cache_key=%s",
        meta.skill_id, meta.sandbox_type, cache_key,
    )
    await sandbox.install_requirements(**kwargs)
