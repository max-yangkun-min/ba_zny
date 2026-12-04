"""Periodic stale sandbox port-block reclamation and explicit user port release.

A user's port block is reclaimed automatically only when:
1. Its allocation grace period has elapsed (``stale_user_ids``), AND
2. Under ``user_port_lifecycle_lock``, BSS authoritatively reports no placement
   or no existing default sandbox container for that user (``"absent"``), AND
3. ``release_if_stale`` confirms no concurrent allocation renewed the block.

Any BSS error or unknown status is fail-safe and leaves the block untouched.
"""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Awaitable, Callable
from pathlib import Path

from blade_agent.host.sandbox.app_ports import (
    SandboxPresence,
    lookup_existing_sandbox_status,
    revoke_user_app_ports_async,
)
from blade_agent.host.sandbox.port_lifecycle_lock import user_port_lifecycle_lock

from .sandbox_port_pool import RECENT_ALLOCATION_SECONDS, SandboxPortPool

logger = logging.getLogger(__name__)

DEFAULT_RECLAIM_IDLE_SECONDS = 30 * 60.0
DEFAULT_RECLAIM_INTERVAL_SECONDS = 5 * 60.0


def configured_reclaim_idle_seconds() -> float:
    raw = os.environ.get("BLADE_SANDBOX_PORT_RECLAIM_IDLE_SECONDS", "").strip()
    if not raw:
        return DEFAULT_RECLAIM_IDLE_SECONDS
    value = float(raw)
    return max(value, float(RECENT_ALLOCATION_SECONDS))


async def reclaim_stale_sandbox_port_blocks(
    port_pool: SandboxPortPool,
    workspace: Path,
    *,
    resolve_subject: Callable[[str], str],
    lookup_sandbox: Callable[[str], Awaitable[SandboxPresence]] = lookup_existing_sandbox_status,
    revoke_bss_ports: Callable[[str], Awaitable[bool]] = revoke_user_app_ports_async,
    idle_seconds: float | None = None,
    now: float | None = None,
) -> list[str]:
    """Reclaim stale port blocks whose BSS sandbox container no longer exists."""
    effective_idle = (
        configured_reclaim_idle_seconds() if idle_seconds is None else idle_seconds
    )
    candidates = await asyncio.to_thread(
        port_pool.stale_user_ids, now=now, idle_seconds=effective_idle
    )
    reclaimed: list[str] = []
    for user_id in sorted(candidates):
        try:
            async with user_port_lifecycle_lock(workspace, user_id):
                subject = await asyncio.to_thread(resolve_subject, user_id)
                presence = await lookup_sandbox(subject)
                if presence != "absent":
                    continue
                released = await asyncio.to_thread(
                    port_pool.release_if_stale,
                    user_id,
                    now=now,
                    idle_seconds=effective_idle,
                )
                if released <= 0:
                    continue
                bss_revoked = False
                try:
                    bss_revoked = await revoke_bss_ports(subject)
                except Exception:  # noqa: BLE001 — best-effort after DB release
                    logger.warning(
                        "BSS app-port revoke raised after releasing block for %s",
                        user_id,
                        exc_info=True,
                    )
            reclaimed.append(user_id)
            logger.info(
                "reclaimed %d stale sandbox port(s) for user %s (bss_revoked=%s)",
                released,
                user_id,
                bss_revoked,
            )
        except Exception:  # noqa: BLE001 — one user failure must not block others
            logger.debug(
                "stale sandbox port reclamation failed for user %s",
                user_id,
                exc_info=True,
            )
    return reclaimed


async def release_user_sandbox_ports(
    port_pool: SandboxPortPool,
    workspace: Path,
    user_id: str,
    *,
    resolve_subject: Callable[[str], str],
    all_hosts: bool = True,
    revoke_bss: bool = True,
    revoke_bss_ports: Callable[[str], Awaitable[bool]] = revoke_user_app_ports_async,
) -> tuple[int, bool]:
    """Explicitly release a user's BA port block(s) and revoke BSS app-port allowances."""
    cleaned = user_id.strip()
    if not cleaned:
        raise ValueError("user_id is required")
    async with user_port_lifecycle_lock(workspace, cleaned):
        subject = await asyncio.to_thread(resolve_subject, cleaned) if revoke_bss else None
        if all_hosts:
            released = await asyncio.to_thread(
                port_pool.release_user_block_all_hosts, cleaned
            )
        else:
            released = await asyncio.to_thread(port_pool.release_user_block, cleaned)
        bss_revoked = False
        if subject is not None:
            bss_revoked = await revoke_bss_ports(subject)
    return released, bss_revoked
