"""Start a topic task through the ordinary session and chat admission paths.

This uses the same server-owned background chat mechanism as project bootstrap,
with chat:start acknowledgement so preparation/submission failures reach HTTP.
There is no new agent lifecycle: after admission, task state stays human-owned.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from typing import Any

from blade_agent.core.events import Event
from blade_agent.host.sessions import SessionStatus
from blade_agent.host.sessions.topic_tasks import TopicTaskStore
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.bridge import create_socket_bridge
from blade_agent.server.deps import (
    get_background_sessions,
    get_engine,
    get_socketio_server,
)

logger = logging.getLogger(__name__)


def task_initial_message(task: dict[str, Any]) -> str:
    message = f"任务 #{task['number']}：{task['title']}"
    if task.get("description"):
        message += f"\n\n{task['description']}"
    return message


async def start_topic_task(
    task: dict[str, Any], auth: AuthenticatedUser, store: TopicTaskStore
) -> str:
    from .sessions import CreateSessionRequest, _registry_token, create_session

    engine = get_engine()
    session_id = ""
    admitted = asyncio.get_running_loop().create_future()
    try:
        created = await create_session(
            CreateSessionRequest(
                chat_group_id=task["group_id"],
                runtime_type="sandbox",
                solution_ref=None,
                compaction_ratio=None,
            ),
            auth=auth,
        )
        session_id = str(created["session_id"])
        await asyncio.to_thread(
            store.set_started_session,
            task["group_id"],
            task["id"],
            auth.user_id,
            session_id,
        )
        bridge = await asyncio.to_thread(
            create_socket_bridge, get_socketio_server(), engine, session_id
        )
        registry_token = await _registry_token(auth)
        message = task_initial_message(task)

        class AdmissionBridge:
            def on_event(self, event: Event) -> None:
                bridge.on_event(event)
                if event.type == "chat:start" and not admitted.done():
                    admitted.set_result(None)

        async def run() -> None:
            try:
                token_scope = (
                    engine._scoped_registry_token(session_id, registry_token)
                    if registry_token
                    else contextlib.nullcontext()
                )
                with token_scope:
                    await engine.chat(
                        session_id,
                        message,
                        display_message=message,
                        headless=False,
                        event_handler=AdmissionBridge(),
                        registry_token=registry_token,
                    )
                if not admitted.done():
                    admitted.set_exception(RuntimeError("助手没有接受任务消息"))
                pending_title = engine.take_pending_session_title(session_id)
                pending_memory = engine.take_pending_memory_extraction(session_id)
                title = await engine.finalize_pending_session_title(
                    session_id, pending_title
                )
                if title:
                    from blade_agent.server.socketio_chat_handlers import (
                        _broadcast_session_intent_updated,
                    )

                    await _broadcast_session_intent_updated(
                        get_socketio_server(), engine, session_id, title
                    )
                await engine.finalize_pending_memory_extraction(
                    session_id, pending_memory
                )
            except asyncio.CancelledError:
                if not admitted.done():
                    admitted.set_exception(RuntimeError("助手启动已取消"))
                if not bridge.chat_ended:
                    await asyncio.to_thread(
                        engine.session_manager.index.update_status,
                        session_id,
                        SessionStatus.INTERRUPTED,
                    )
                    bridge.on_event(
                        Event(
                            type="chat:end",
                            session_id=session_id,
                            payload={"status": "interrupted"},
                        )
                    )
                raise
            except Exception as exc:
                if not admitted.done():
                    admitted.set_exception(exc)
                else:
                    logger.exception(
                        "Topic task agent failed after admission: task=%s", task["id"]
                    )
                if not bridge.chat_ended:
                    bridge.on_event(
                        Event(
                            type="system:error",
                            session_id=session_id,
                            payload={"message": str(exc)},
                        )
                    )
                    bridge.on_event(
                        Event(
                            type="chat:end",
                            session_id=session_id,
                            payload={"status": "failed"},
                        )
                    )
            finally:
                try:
                    await engine.release_session_runtime_after_chat(session_id)
                finally:
                    if (
                        get_background_sessions().get(session_id)
                        is asyncio.current_task()
                    ):
                        get_background_sessions().pop(session_id, None)

        background = asyncio.create_task(run(), name=f"topic-task:{session_id}")
        get_background_sessions()[session_id] = background
        await asyncio.shield(admitted)
        return session_id
    except BaseException:
        if session_id:
            background = get_background_sessions().get(session_id)
            if background is not None and not background.done():
                background.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await background
            with contextlib.suppress(Exception):
                await engine.delete_session_async(session_id)
        raise
