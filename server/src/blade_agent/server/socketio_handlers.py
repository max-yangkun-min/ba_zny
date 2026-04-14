"""Socket.IO event handlers: chat, stop, subscribe/unsubscribe."""

from __future__ import annotations

import asyncio
import logging
import re
from typing import Any

import socketio

from blade_agent.host.sessions import ModeId
from blade_agent.server.auth import resolve_authenticated_user
from blade_agent.server.bridge import SocketBridge, shared_viewer_room
from blade_agent.server.deps import get_background_sessions, get_engine, get_user_db
from blade_agent.host import ProjectionBuilder

log = logging.getLogger(__name__)

_SESSION_ID_RE = re.compile(r"^[a-z0-9-]{8,64}$")


def register_handlers(sio: socketio.AsyncServer) -> None:
    """Register all Socket.IO event handlers."""

    @sio.event
    async def connect(sid: str, environ: dict, auth: dict | None = None) -> bool | None:
        """Authenticate on connect via local JWT or Casdoor token in auth dict."""
        del environ
        if not auth or "token" not in auth:
            return False
        token = auth["token"]
        if not isinstance(token, str) or not token.strip():
            return False
        auth_user = await asyncio.to_thread(
            resolve_authenticated_user, token, get_user_db()
        )
        if auth_user is None:
            return False
        await sio.save_session(
            sid,
            {"user_id": auth_user.user_id, "username": auth_user.username},
        )
        log.info("authenticated user=%s sid=%s", auth_user.username, sid)

    @sio.event
    async def disconnect(sid: str) -> None:
        pass  # background sessions keep running

    async def _resolve_session_access_level(sid: str, session_id: str) -> str | None:
        if not isinstance(session_id, str) or not _SESSION_ID_RE.fullmatch(session_id):
            return None

        socket_session = await sio.get_session(sid)
        if not isinstance(socket_session, dict):
            return None
        user_id = socket_session.get("user_id")
        if not isinstance(user_id, str):
            return None

        engine = get_engine()
        session = engine.get_session(session_id)
        if not session:
            return None
        if session.user_id in (None, user_id):
            return "owner"
        if session.shared:
            return "viewer"
        return None

    async def _require_session_access(sid: str, session_id: str) -> bool:
        return await _resolve_session_access_level(sid, session_id) is not None

    async def _require_session_owner(sid: str, session_id: str) -> bool:
        return await _resolve_session_access_level(sid, session_id) == "owner"

    @sio.on("session:subscribe")  # type: ignore[misc]
    async def subscribe(sid: str, data: dict[str, Any]) -> None:
        session_id = data.get("session_id", "")
        if not isinstance(session_id, str) or not session_id:
            return
        access_level = await _resolve_session_access_level(sid, session_id)
        if access_level is None:
            await sio.emit(
                "system:error", {"message": "Access denied for session"}, to=sid
            )
            return

        room = session_id if access_level == "owner" else shared_viewer_room(session_id)
        await sio.enter_room(sid, room)

    @sio.on("session:unsubscribe")  # type: ignore[misc]
    async def unsubscribe(sid: str, data: dict[str, Any]) -> None:
        session_id = data.get("session_id", "")
        if isinstance(session_id, str) and session_id:
            await sio.leave_room(sid, session_id)
            await sio.leave_room(sid, shared_viewer_room(session_id))

    @sio.on("chat:send")  # type: ignore[misc]
    async def chat_send(sid: str, data: dict[str, Any]) -> None:
        session_id = data.get("session_id", "")
        message = data.get("message", "")
        askuser_answer = data.get("askuser_answer")
        mode = data.get("mode")  # optional: "planning" | "executing"
        if not session_id or message in ("", None, []):
            await sio.emit(
                "system:error", {"message": "Missing session_id or message"}, to=sid
            )
            return
        if not isinstance(session_id, str) or not await _require_session_owner(
            sid, session_id
        ):
            await sio.emit("system:error", {"message": "Access denied for session"}, to=sid)
            return

        engine = get_engine()
        bg = get_background_sessions()

        # Check if session already has a running task
        if session_id in bg and not bg[session_id].done():
            await sio.emit(
                "system:error",
                {"message": "Session already has an active chat"},
                to=sid,
            )
            return

        session = engine.get_session(session_id)
        if not session:
            await sio.emit("system:error", {"message": "Session not found"}, to=sid)
            return

        current_mode = engine.get_mode(session_id)
        has_resume_payload = isinstance(askuser_answer, dict) and bool(askuser_answer)

        # Set up event bridge for this session
        bridge = SocketBridge(
            sio,
            session_id,
            projection_builder=ProjectionBuilder(engine.display_name_for_tool),
            viewer_projection_builder=ProjectionBuilder(engine.display_name_for_tool),
            is_session_shared=lambda sid: bool(
                (shared_session := engine.get_session(sid)) and shared_session.shared
            ),
        )

        async def _run() -> None:
            pending_title: dict[str, Any] | None = None
            pending_memory: dict[str, Any] | None = None
            try:
                if mode in {ModeId.PLANNING.value, ModeId.EXECUTING.value} and current_mode != mode:
                    await engine.switch_mode(session_id, ModeId(mode), event_handler=bridge)

                await engine.chat(
                    session_id,
                    message,
                    askuser_answer=askuser_answer if has_resume_payload else None,
                    event_handler=bridge,
                )
                pending_title = engine.take_pending_session_title(session_id)
                pending_memory = engine.take_pending_memory_extraction(session_id)
            except Exception as e:
                log.exception("engine.chat failed for session %s", session_id)
                await sio.emit(
                    "system:error",
                    {"message": str(e), "session_id": session_id},
                    room=session_id,
                )
                chat_end_payload = {"session_id": session_id, "status": "failed"}
                await sio.emit("chat:end", chat_end_payload, room=session_id)
                current_session = engine.get_session(session_id)
                if current_session is not None and current_session.shared:
                    await sio.emit(
                        "chat:end",
                        chat_end_payload,
                        room=shared_viewer_room(session_id),
                    )
            finally:
                bg.pop(session_id, None)
                try:
                    await engine.finalize_pending_session_title(session_id, pending_title)
                except Exception:
                    log.exception(
                        "session title generation failed for session %s",
                        session_id,
                    )
                try:
                    await engine.finalize_pending_memory_extraction(session_id, pending_memory)
                except Exception:
                    log.exception("memory extraction failed for session %s", session_id)

        task = asyncio.create_task(_run())
        bg[session_id] = task

    @sio.on("chat:stop")  # type: ignore[misc]
    async def chat_stop(sid: str, data: dict) -> None:
        session_id = data.get("session_id", "")
        if not isinstance(session_id, str) or not await _require_session_owner(
            sid, session_id
        ):
            await sio.emit("system:error", {"message": "Access denied for session"}, to=sid)
            return
        bg = get_background_sessions()
        task = bg.get(session_id)
        if task and not task.done():
            engine = get_engine()
            engine.stop(session_id)
