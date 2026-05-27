"""Periodic cleanup for stale LLM payload logs."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

from .index import SessionIndex
from .payload_log_store import PayloadLogStore

logger = logging.getLogger(__name__)


async def cleanup_loop(
    store: PayloadLogStore,
    index: SessionIndex,
    *,
    interval_s: float = 3600,
    stale_days: int = 5,
) -> None:
    while True:
        try:
            cutoff = datetime.now(timezone.utc) - timedelta(days=stale_days)
            for session_id in index.find_stale_unpinned(cutoff):
                await store.purge_session(session_id)
                await store.close_session(session_id)
        except Exception:
            logger.warning("payload cleanup failed", exc_info=True)
        await asyncio.sleep(interval_s)
