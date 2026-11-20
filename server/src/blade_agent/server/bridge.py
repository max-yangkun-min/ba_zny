"""Socket.IO room names and session creation notifications."""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from .socketio_bridge import BusinessSocket

logger = logging.getLogger(__name__)


def shared_viewer_room(session_id: str) -> str:
    return f"{session_id}:shared"


def token_room(session_id: str) -> str:
    return f"{session_id}:tokens"


def shared_viewer_token_room(session_id: str) -> str:
    return f"{session_id}:shared:tokens"


def status_room(session_id: str) -> str:
    return f"{session_id}:status"


def user_room(user_id: str) -> str:
    """Room shared by all authenticated Socket.IO clients for one user."""
    return f"user:{user_id}"


async def broadcast_session_created(
    sio: BusinessSocket,
    user_id: str,
    session_id: str,
) -> None:
    """Notify every connected client after a user-visible session is ready.

    ``session`` carries the same object as a ``GET /api/sessions`` list item so
    clients can place the new session without fetching it again.  It is
    optional: when the session cannot be read, the event keeps the original
    ``{"session_id": ...}`` shape.
    """
    payload: dict[str, Any] = {"session_id": session_id}
    session = await _created_session_snapshot(user_id, session_id)
    if session is not None:
        payload["session"] = session
    try:
        await sio.emit(
            "session:created",
            payload,
            room=user_room(user_id),
        )
    except Exception:
        logger.warning(
            "failed to broadcast session creation: user=%s session=%s",
            user_id,
            session_id,
            exc_info=True,
        )


async def _created_session_snapshot(
    user_id: str,
    session_id: str,
) -> dict[str, Any] | None:
    """Serialize the new session off the event loop.

    Building the list item reads the session index, the runtime binding and the
    session config file, all synchronous.  Session creation is not a hot path,
    but those reads still must not run on the event loop.
    """
    try:
        return await asyncio.to_thread(_load_created_session, user_id, session_id)
    except Exception:
        logger.debug(
            "failed to serialize created session: user=%s session=%s",
            user_id,
            session_id,
            exc_info=True,
        )
        return None


def _load_created_session(user_id: str, session_id: str) -> dict[str, Any] | None:
    from fastapi.encoders import jsonable_encoder

    from .deps import get_engine
    from .routes.sessions_helpers import _session_to_dict

    session = get_engine().get_session(session_id)
    if session is None:
        return None
    return jsonable_encoder(_session_to_dict(session, user_id))


async def broadcast_user_session_created(user_id: str, session_id: str) -> None:
    """Resolve the app Socket.IO server when a background task runs."""
    from .deps import get_socketio_server

    try:
        sio = get_socketio_server()
    except Exception:
        logger.warning(
            "failed to resolve Socket.IO server for session creation: "
            "user=%s session=%s",
            user_id,
            session_id,
            exc_info=True,
        )
        return
    await broadcast_session_created(sio, user_id, session_id)
