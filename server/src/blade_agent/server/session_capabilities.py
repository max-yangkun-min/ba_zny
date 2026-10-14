"""Locate retained connection/replay capabilities, never a session creator."""
from __future__ import annotations

from . import deps
from .daemon_forward import daemon_worker_url, is_forwarding_enabled


def retained_session_worker(session_id: str) -> str | None:
    """Call on a worker thread: binding and session attributes live in the DB."""
    if not is_forwarding_enabled():
        return None
    return daemon_worker_url() if has_retained_session_capability(session_id) else None


def has_retained_session_capability(session_id: str) -> bool:
    binding = deps.get_session_runtime_index().get_including_closed(session_id)
    if binding is not None and binding.runtime_type == "native":
        return True
    session = deps.get_engine().get_session(session_id)
    return session is not None and (getattr(session, "replay_state", None) or {}).get("status") == "replay"
