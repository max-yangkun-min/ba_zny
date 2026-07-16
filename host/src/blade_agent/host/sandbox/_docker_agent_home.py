"""Prepare the immutable Blade agent home exposed to sandboxes."""

from __future__ import annotations

import asyncio
import io
import logging
import tarfile
import threading
from pathlib import Path

import docker.models.containers

logger = logging.getLogger(__name__)

GLOBAL_AGENTS_DIR = "/root/.agents"
GLOBAL_SKILLS_DIR = "/root/.agents/skills"
GLOBAL_AGENTS_MD = "/root/.agents/AGENTS.md"
BAKED_AGENTS_MD_SOURCE = "/opt/blade/sandbox-meta/AGENTS.md"
_builtin_skills_archives: dict[Path, bytes] = {}
_builtin_skills_archive_lock = threading.Lock()


async def install_agent_home(
    container: docker.models.containers.Container,
    *,
    builtin_skills_source: Path | None = None,
) -> None:
    """Install AGENTS.md and, when no bind source exists, copy builtin Skills."""
    command = (
        f"mkdir -p {GLOBAL_AGENTS_DIR} && "
        f"cp {BAKED_AGENTS_MD_SOURCE} {GLOBAL_AGENTS_MD}"
    )
    try:
        result = await asyncio.to_thread(container.exec_run, ["sh", "-c", command])
    except Exception:
        logger.warning("铺设 ~/.agents/AGENTS.md 失败", exc_info=True)
        return
    if getattr(result, "exit_code", 0) not in (0, None):
        logger.warning("铺设 ~/.agents/AGENTS.md 返回非零: %s", result.output)
        return
    if builtin_skills_source is None:
        return
    prepare = await asyncio.to_thread(
        container.exec_run,
        ["sh", "-c", f"rm -rf {GLOBAL_SKILLS_DIR} && mkdir -p {GLOBAL_SKILLS_DIR}"],
    )
    if getattr(prepare, "exit_code", 0) not in (0, None):
        logger.warning("准备 builtin Skills 目录返回非零: %s", prepare.output)
        return
    try:
        archive = _cached_builtin_skills_archive(builtin_skills_source)
        await asyncio.to_thread(
            container.put_archive,
            GLOBAL_SKILLS_DIR,
            archive,
        )
    except Exception:
        logger.warning("回退复制 builtin Skills 失败", exc_info=True)


def _cached_builtin_skills_archive(source: Path) -> bytes:
    root = source.resolve()
    with _builtin_skills_archive_lock:
        cached = _builtin_skills_archives.get(root)
        if cached is not None:
            return cached
        payload = io.BytesIO()
        with tarfile.open(fileobj=payload, mode="w") as archive:
            for skill_dir in sorted(root.iterdir(), key=lambda path: path.name):
                if skill_dir.is_dir() and (skill_dir / "SKILL.md").is_file():
                    archive.add(skill_dir, arcname=skill_dir.name)
        value = payload.getvalue()
        _builtin_skills_archives.clear()
        _builtin_skills_archives[root] = value
        return value
