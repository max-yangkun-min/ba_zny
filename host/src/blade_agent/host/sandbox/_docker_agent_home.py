"""Prepare the immutable Blade agent home exposed to sandboxes."""

from __future__ import annotations

import asyncio
import logging

import docker.models.containers

logger = logging.getLogger(__name__)

GLOBAL_AGENTS_DIR = "/root/.agents"
GLOBAL_SKILLS_DIR = "/root/.agents/skills"
GLOBAL_AGENTS_MD = "/root/.agents/AGENTS.md"
BAKED_AGENTS_MD_SOURCE = "/opt/blade/sandbox-meta/AGENTS.md"


async def install_agent_home(container: docker.models.containers.Container) -> None:
    """Copy the global AGENTS.md; builtin skills are already mounted read-only."""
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
