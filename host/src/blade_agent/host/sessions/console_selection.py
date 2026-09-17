"""Record selected settings alongside the existing off-thread history load."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .manager import SessionManager
    from .history import JsonlHistoryStore

from ..db import get_host_id


def load_history_with_selection(
    manager: SessionManager,
    session_id: str,
    model: str | None,
    reasoning_level: str | None,
    thinking: bool | None,
    enabled: bool = True,
) -> JsonlHistoryStore:
    store = manager.history_store(session_id)
    if not enabled:
        return store
    try:
        if thinking is None:
            thinking = (store.session_header() or {}).get("enable_thinking")
        store.append_annotation(
            {
                "kind": "console_selection",
                "data": {
                    "node_id": get_host_id(),
                    "model": model or "",
                    "reasoning_level": reasoning_level
                    or ("off" if thinking is False else "default"),
                },
            }
        )
    except Exception:
        logging.getLogger(__name__).warning(
            "Console selection recording failed", exc_info=True
        )
    return store
