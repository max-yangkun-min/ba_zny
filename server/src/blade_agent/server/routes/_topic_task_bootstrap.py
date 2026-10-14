"""Start a topic task through ordinary session and runner admission paths.

HTTP acknowledges a real chat:start, not queue submission. After admission,
task state stays human-owned; the background task only observes the run.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from typing import Any

from blade_agent.core.events import Event
from blade_agent.host.runner_port import RunDeliveryError, RunObservationError
from blade_agent.host.sessions.topic_tasks import TopicTaskStore
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_background_sessions, get_engine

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
    background: asyncio.Task[None] | None = None
    admitted: asyncio.Future[None] = asyncio.get_running_loop().create_future()
    # The HTTP observer can disconnect before admission finishes. Retrieve late
    # failures even then; cleanup belongs to run(), not to the HTTP lifetime.
    admitted.add_done_callback(
        lambda done: done.exception() if not done.cancelled() else None
    )
    try:
        created = await create_session(
            CreateSessionRequest(
                initiator="ui",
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
        registry_token = await _registry_token(auth)
        message = task_initial_message(task)
        started = False
        admission_error: RuntimeError | None = None

        class AdmissionBridge:
            def on_event(self, event: Event) -> None:
                nonlocal started, admission_error
                if event.session_id != session_id:
                    return
                # Engine scopes this callback to the submitted run's ticket.
                # No SocketBridge forwarding: R5 is the only socket publisher.
                if event.type == "chat:start" and admission_error is None:
                    started = True
                    if not admitted.done():
                        admitted.set_result(None)
                elif event.type == "chat:end" and not started:
                    admission_error = RuntimeError(
                        str(event.payload.get("error") or "助手没有接受任务消息")
                    )

        async def run() -> None:
            observed_terminal = False
            try:
                token_scope = (
                    engine._scoped_registry_token(session_id, registry_token)
                    if registry_token
                    else contextlib.nullcontext()
                )
                with token_scope:
                    result = await engine.chat(
                        session_id,
                        message,
                        display_message=message,
                        headless=False,
                        event_handler=AdmissionBridge(),
                        registry_token=registry_token,
                    )
                observed_terminal = True
                if not started:
                    raise admission_error or RuntimeError(
                        getattr(result, "error", None) or "助手没有接受任务消息"
                    )
            except asyncio.CancelledError:
                # This may happen during server shutdown after submission. Do
                # not interrupt, mark terminal, or delete the actual runner.
                if not admitted.done():
                    admitted.cancel()
                raise
            except Exception as exc:
                if not started:
                    # Accepted or uncertain delivery can outlive the HTTP
                    # observer before its local start confirmation arrives.
                    if not isinstance(exc, (RunDeliveryError, RunObservationError)):
                        with contextlib.suppress(Exception):
                            await engine.delete_session_async(session_id)
                    if not admitted.done():
                        admitted.set_exception(exc)
                else:
                    logger.exception(
                        "Topic task observer failed after admission: task=%s", task["id"]
                    )
            finally:
                try:
                    if started and observed_terminal:
                        await engine.release_session_runtime_after_chat(session_id)
                finally:
                    if get_background_sessions().get(session_id) is asyncio.current_task():
                        get_background_sessions().pop(session_id, None)

        background = asyncio.create_task(run(), name=f"topic-task:{session_id}")
        get_background_sessions()[session_id] = background
        await asyncio.shield(admitted)
        return session_id
    except BaseException:
        # Once dispatched, run() owns startup-failure cleanup. Cancelling an
        # HTTP observer must leave both its background observer and run intact.
        if session_id and background is None:
            with contextlib.suppress(Exception):
                await engine.delete_session_async(session_id)
        raise
