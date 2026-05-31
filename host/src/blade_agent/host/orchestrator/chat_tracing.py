"""Tracing helpers for chat orchestration."""

from __future__ import annotations

import logging
import threading
from typing import Any

logger = logging.getLogger(__name__)


def finish_chat_tracing(
    *,
    provider: Any | None,
    flush_lock: threading.Lock,
    session_id: str,
    chat_run_id: str,
    status: str,
    duration_ms: int,
) -> None:
    if provider is None:
        return
    try:
        provider.on_chat_end(
            session_id=session_id,
            chat_run_id=chat_run_id,
            loop_name="root",
            metadata={"status": status, "duration_ms": duration_ms},
        )
    except Exception:
        logger.warning("tracing on_chat_end failed", exc_info=True)

    def _flush_in_background() -> None:
        if not flush_lock.acquire(blocking=False):
            return
        try:
            provider.flush()
        except Exception:
            logger.warning("tracing flush failed", exc_info=True)
        finally:
            flush_lock.release()

    try:
        threading.Thread(
            target=_flush_in_background,
            name="tracing-flush",
            daemon=True,
        ).start()
    except Exception:
        logger.warning("tracing flush thread start failed", exc_info=True)
