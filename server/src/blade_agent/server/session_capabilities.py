"""Locate retained connection/replay capabilities, never a session creator."""
from __future__ import annotations

from . import deps
from .daemon_forward import daemon_worker_url, is_forwarding_enabled


def retained_session_worker(session_id: str) -> str | None:
    """Call on a worker thread: session attributes live in the DB."""
    if not is_forwarding_enabled():
        return None
    return daemon_worker_url() if has_retained_session_capability(session_id) else None


def has_retained_session_capability(session_id: str) -> bool:
    session = deps.get_engine().get_session(session_id)
    return session is not None and (getattr(session, "replay_state", None) or {}).get("status") == "replay"
