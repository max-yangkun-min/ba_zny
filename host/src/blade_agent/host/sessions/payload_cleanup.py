"""Periodic cleanup for stale LLM payload logs."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

from blade_agent.host.worker_roles import is_primary_worker

from .index import SessionIndex
from .payload_log_store import METRICS_RETENTION_DAYS, PayloadLogStore

logger = logging.getLogger(__name__)


async def cleanup_loop(
    store: PayloadLogStore,
    index: SessionIndex,
    *,
    interval_s: float = 3600,
    stale_days: int = 5,
    metrics_days: int = METRICS_RETENTION_DAYS,
) -> None:
    if not is_primary_worker():
        return
    await asyncio.sleep(min(30, interval_s))
    while True:
        try:
            cutoff = datetime.now(timezone.utc) - timedelta(days=stale_days)
            for session_id in await asyncio.to_thread(index.find_stale_unpinned, cutoff):
                await store.close_session(session_id)
                await store.purge_snapshots_if_stale(session_id, cutoff.isoformat())
            metrics_cutoff = datetime.now(timezone.utc) - timedelta(days=metrics_days)
            await store.purge_metrics_before(metrics_cutoff.isoformat())
        except Exception:
            logger.warning("payload cleanup failed", exc_info=True)
        await asyncio.sleep(interval_s)
