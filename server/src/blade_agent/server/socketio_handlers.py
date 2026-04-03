"""Socket.IO event handlers: chat, stop, subscribe/unsubscribe."""

from __future__ import annotations

import asyncio
import logging
import re
from typing import Any

import socketio

from blade_agent.server.auth import verify_token
from blade_agent.server.bridge import SocketBridge
from blade_agent.server.deps import get_background_sessions, get_engine

log = logging.getLogger(__name__)

_SESSION_ID_RE = re.compile(r"^[a-z0-9-]{8,64}$")


def register_handlers(sio: socketio.AsyncServer) -> None:
    """Register all Socket.IO event handlers."""

    @sio.event
    async def connect(sid: str, environ: dict, auth: dict | None = None) -> bool | None:
        """Authenticate on connect via JWT in auth dict."""
        if not auth or "token" not in auth:
            return False
        payload = verify_token(auth["token"])
        if not payload:
            return False
        await sio.save_session(
            sid, {"user_id": payload["sub"], "username": payload["username"]}
        )
        log.info("authenticated user=%s sid=%s", payload["username"], sid)

    @sio.event
    async def disconnect(sid: str) -> None:
        pass  # background sessions keep running

    async def _require_session_owner(sid: str, session_id: str) -> bool:
        if not isinstance(session_id, str) or not _SESSION_ID_RE.fullmatch(session_id):
            return False

        socket_session = await sio.get_session(sid)
        if not isinstance(socket_session, dict):
            return False
        user_id = socket_session.get("user_id")
        if not isinstance(user_id, str):
            return False

        engine = get_engine()
        session = engine.get_session(session_id)
        if not session:
            return False
        if session.user_id and session.user_id != user_id:
            return False
        return True

    @sio.on("session:subscribe")  # type: ignore[misc]
    async def subscribe(sid: str, data: dict[str, Any]) -> None:
        session_id = data.get("session_id", "")
        if not isinstance(session_id, str) or not session_id:
            return
        if not await _require_session_owner(sid, session_id):
            await sio.emit(
                "system:error", {"message": "Access denied for session"}, to=sid
            )
            return

        await sio.enter_room(sid, session_id)
        try:
            engine = get_engine()
            plan_file = engine.get_session_sandbox(session_id) / "PLAN.yaml"
            if plan_file.exists():
                plan_yaml = await asyncio.to_thread(plan_file.read_text, encoding="utf-8")
                if plan_yaml.strip():
                    await sio.emit(
                        "plan:status:update",
                        {
                            "plan_yaml": plan_yaml,
                            "session_id": session_id,
                            "_statuses": {},
                        },
                        to=sid,
                    )
        except Exception:
            log.exception("Failed to read PLAN.yaml for session %s", session_id)

    @sio.on("session:unsubscribe")  # type: ignore[misc]
    async def unsubscribe(sid: str, data: dict[str, Any]) -> None:
        session_id = data.get("session_id", "")
        if isinstance(session_id, str) and session_id:
            await sio.leave_room(sid, session_id)

    @sio.on("chat:send")  # type: ignore[misc]
    async def chat_send(sid: str, data: dict[str, Any]) -> None:
        session_id = data.get("session_id", "")
        message = data.get("message", "")
        mode = data.get("mode")  # optional: "planning" | "executing"
        if not session_id or message in ("", None, []):
            await sio.emit(
                "system:error", {"message": "Missing session_id or message"}, to=sid
            )
            return
        if not isinstance(session_id, str) or not await _require_session_owner(sid, session_id):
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

        # Set up event bridge for this session
        bridge = SocketBridge(sio, session_id)
        engine.set_event_handler(bridge)

        async def _run() -> None:
            pending_title: dict[str, str] | None = None
            pending_memory: dict | None = None
            try:
                # Validate session exists before mode transitions
                session = engine.get_session(session_id)
                if not session:
                    await sio.emit(
                        "system:error",
                        {"message": "Session not found"},
                        to=sid,
                    )
                    await sio.emit("chat:end", {"session_id": session_id}, to=sid)
                    return

                current_mode = engine.get_mode(session_id)
                # Auto-enter planning mode if client requests it
                if mode == "planning" and current_mode != "planning":
                    engine.enter_planning_mode(session_id)
                # Auto-exit planning mode if client switched back to executing
                elif mode == "executing" and current_mode == "planning":
                    await engine.exit_planning_mode(session_id)

                await engine.chat(session_id, message)
                pending_title = engine.take_pending_session_title(session_id)
                pending_memory = engine.take_pending_memory_extraction(session_id)
            except Exception as e:
                log.exception("engine.chat failed for session %s", session_id)
                await sio.emit(
                    "system:error",
                    {"message": str(e), "session_id": session_id},
                    room=session_id,
                )
                await sio.emit(
                    "chat:end",
                    {"session_id": session_id, "status": "failed"},
                    room=session_id,
                )
            finally:
                bg.pop(session_id, None)
                try:
                    await engine.finalize_pending_session_title(session_id, pending_title)
                except Exception:
                    log.exception(
                        "session title generation failed for session %s", session_id
                    )
                try:
                    await engine.finalize_pending_memory_extraction(
                        session_id, pending_memory
                    )
                except Exception:
                    log.exception(
                        "memory extraction failed for session %s", session_id
                    )
                # Notify session status + intent (may have been set from first message)
                session = engine.get_session(session_id)
                if session:
                    await sio.emit(
                        "session:status",
                        {
                            "session_id": session_id,
                            "status": session.status.value,
                            "intent": session.intent,
                        },
                        room=session_id,
                    )

        task = asyncio.create_task(_run())
        bg[session_id] = task

    @sio.on("chat:stop")  # type: ignore[misc]
    async def chat_stop(sid: str, data: dict) -> None:
        session_id = data.get("session_id", "")
        bg = get_background_sessions()
        task = bg.get(session_id)
        if task and not task.done():
            engine = get_engine()
            engine.stop()

    @sio.on("interactive:stdin")  # type: ignore[misc]
    async def interactive_stdin(sid: str, data: dict[str, Any]) -> None:
        session_id = data.get("session_id", "")
        text = data.get("data", "")
        if not isinstance(session_id, str) or not isinstance(text, str):
            await sio.emit("system:error", {"message": "Missing session_id or data"}, to=sid)
            return
        if not await _require_session_owner(sid, session_id):
            await sio.emit("system:error", {"message": "Access denied for session"}, to=sid)
            return
        engine = get_engine()
        ok = await engine.send_interactive_stdin(session_id, text)
        if not ok:
            await sio.emit(
                "system:error",
                {"message": "No active interactive session", "session_id": session_id},
                to=sid,
            )
