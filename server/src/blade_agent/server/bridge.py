"""Bridge: Engine EventHandler -> Socket.IO room emitter."""

from __future__ import annotations

import asyncio
import json
import logging
import time
import weakref
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from .socketio_bridge import BusinessSocket

from blade_agent.core.events import Event, EventHandler
from blade_agent.host.sessions import is_daemon_backed
from blade_agent.host._tool_ui_meta import extract_tool_ui_payload as _extract_tool_ui_payload
from blade_agent.host._tool_bridge_meta import extract_tool_bridge_payload as _extract_tool_bridge_payload

from .observability import (
    observe_chat_event,
    observe_socket_emit,
    observe_stage_duration_ms,
    observe_stream_delta,
)

logger = logging.getLogger(__name__)

_FORWARDED_CONTROL_EVENTS = frozenset(
    {
        "artifact:created",
        "artifact:updated",
        "bg:started",
        "bg:tasks_completed",
        "agent:end",
        "chat:start",
        "chat:end",
        "skills:changed",
        "system:error",
        "session:rewind",
        # ship-attack v2：首次触发 skill 自动绑定后通知前端同步 intent / bound_skill_id，
        # 避免成果表改名需要刷新才能看到（见 engine._maybe_bind_first_skill）
        "session:updated",
        "task:updated",
        "task:synced",
    }
)
_VIEWER_CONTROL_EVENTS = frozenset(
    {"chat:start", "chat:end", "session:rewind", "session:updated"}
)
_STATUS_ROOM_EVENTS = frozenset(
    {"chat:start", "chat:end", "session:updated", "task:updated", "task:synced", "system:error"}
)
_COMPACTION_EVENTS = frozenset(
    {
        "compaction:start",
        "compaction:progress",
        "compaction:end",
        "compaction:abort",
        "compaction:error",
    }
)
_VIEWER_PROJECTION_EVENTS = frozenset(
    {
        "memory:inject:done",
        "memory:inject:none",
        "loop:turn",
        "mode:change",
        "plan:status:update",
        "llm:thinking:delta",
        "llm:content:delta",
        "llm:stream:reset",
        "llm:tool_call:created",
        "llm:tool_call:arguments:delta",
        "llm:content:done",
        "llm:response:done",
        "tool:result:delta",
        "tool:result:done",
        "tool:approval:required",
        "loop:child_pause",
        "loop:ask_user_answer",
        "chat:end",
        *_COMPACTION_EVENTS,
    }
)
_RAW_FORWARDED_EVENTS = frozenset(
    {
        *_VIEWER_PROJECTION_EVENTS,
        "workspace:changed",
        "agent:start",
        "agent:end",
        "bg:started",
        "bg:tasks_completed",
        "context:entry",
        "user:message",
        "session:post_chat_followup",
        "loop:tool_ui",
        "loop:tool_bridge",
        "workflow:run:start",
        "workflow:step",
        "workflow:log",
        "workflow:run:end",
    }
)
_STREAM_DELTA_EVENTS = frozenset(
    {
        "llm:thinking:delta",
        "llm:content:delta",
        "llm:tool_call:arguments:delta",
        "tool:result:delta",
    }
)
_TOKEN_OVERLAY_EVENTS = frozenset(
    {
        "llm:thinking:delta",
        "llm:content:delta",
        "llm:tool_call:arguments:delta",
        "tool:result:delta",
    }
)
_FILE_OP_ACTIONS = frozenset({"Write", "Edit", "MultiEdit"})
_FILE_OP_CONTENT_PREVIEW_LIMIT = 200_000
_AGENT_BOARD_FILE_OP_EVENTS = frozenset(
    {
        "llm:tool_call:created",
        "llm:tool_call:arguments:delta",
        "llm:response:done",
    }
)
_AGENT_BOARD_PARTIAL_EMIT_INTERVAL = 0.05


def _background_task_status(payload: dict[str, Any]) -> str:
    """Match backgroundTaskStatus in the SDK projection builder."""
    tasks = payload.get("tasks")
    if not isinstance(tasks, list):
        return "done"
    for task in tasks:
        if not isinstance(task, dict):
            continue
        if task.get("status") in {"failed", "cancelled", "lost"}:
            return "error"
        exit_code = task.get("exit_code")
        if isinstance(exit_code, (int, float)) and exit_code != 0:
            return "error"
    return "done"


# Five visible updates per second keep text perceptibly streaming while avoiding
# tiny Socket.IO packets that dominate event-loop scheduling under concurrency.
_RAW_EVENT_FLUSH_INTERVAL = 0.2
# Keep raw Socket.IO messages well below common Engine.IO / WebSocket frame
# limits. Large text tool results are streamed in smaller deltas, and batches
# are capped independently so several normal events cannot form one huge frame.
_RAW_SOCKET_PAYLOAD_LIMIT = 512 * 1024
_TOOL_RESULT_CHUNK_BYTES = 256 * 1024
# session -> agent-board project 的归属在会话生命周期内基本不变，但存在
# 会话运行中被挂到项目上的场景，所以缓存带 TTL 而不是永久缓存。
_AGENT_BOARD_PROJECT_CACHE_TTL_SECONDS = 30.0


class _OrderedEmitChain:
    """FIFO tail shared by every bridge serving one Socket.IO session."""

    __slots__ = ("tail", "__weakref__")

    def __init__(self) -> None:
        self.tail: asyncio.Task[None] | None = None


# A bridge is normally created once per chat run, so keeping the tail on the
# bridge itself does not serialize a delayed terminal event with the next run's
# newly-created bridge.  Key the chain by the actual Socket.IO server and
# session; WeakKeyDictionary lets test/embedded servers be collected without a
# process-lifetime session leak.
_ORDERED_EMIT_CHAINS: weakref.WeakKeyDictionary[
    Any, weakref.WeakValueDictionary[str, _OrderedEmitChain]
] = weakref.WeakKeyDictionary()


def _ordered_emit_chain_for(sio: Any, session_id: str) -> _OrderedEmitChain:
    try:
        chains = _ORDERED_EMIT_CHAINS.get(sio)
        if chains is None:
            chains = weakref.WeakValueDictionary()
            _ORDERED_EMIT_CHAINS[sio] = chains
    except TypeError:
        # Socket.IO servers are weak-referenceable in production. Keep a
        # clear failure for an incompatible test double instead of silently
        # returning to per-bridge ordering, which would reintroduce the race.
        raise TypeError("Socket.IO server must be weak-referenceable") from None
    return chains.setdefault(session_id, _OrderedEmitChain())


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
        # Session creation is already durable. Realtime notification failure
        # must not turn the creating request into an error.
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


def create_socket_bridge(
    sio: BusinessSocket,
    engine: Any,
    session_id: str,
) -> "SocketBridge":
    """Create the raw-event Socket.IO bridge for a session run."""
    from .deps import get_session_runtime_index

    session = engine.get_session(session_id)

    def _workspace_is_watchable(sid: str) -> bool:
        binding = get_session_runtime_index().get(sid)
        return binding is None or not is_daemon_backed(binding.runtime_type)

    def _session_has_viewers(sid: str) -> bool:
        shared_session = engine.get_session(sid)
        if shared_session and shared_session.shared:
            return True
        try:
            from .deps import get_agent_board_store_optional

            store = get_agent_board_store_optional()
            return store is not None and store.get_by_session(sid) is not None
        except Exception:
            return False

    def _persist_turn_timing(
        sid: str, loop_name: str, turn_id: str, duration_ms: float
    ) -> None:
        engine.session_manager.history_store(sid).append_annotation(
            {
                "kind": "turn_timing",
                "loop_name": loop_name,
                "data": {
                    "turn_id": turn_id,
                    "first_token_delivery_ms": duration_ms,
                },
            }
        )

    return SocketBridge(
        sio,
        session_id,
        is_session_shared=_session_has_viewers,
        solution_id=getattr(session, "solution_id", None),
        template_id=getattr(session, "template_id", None),
        display_name_resolver=engine.display_name_for_tool,
        workspace_path_resolver=engine.get_session_sandbox,
        workspace_watchable_resolver=_workspace_is_watchable,
        persist_turn_timing=_persist_turn_timing,
    )


class SocketBridge(EventHandler):
    """Implements EventHandler protocol, emits events to a Socket.IO room."""

    def __init__(
        self,
        sio: BusinessSocket,
        session_id: str,
        *,
        is_session_shared: Callable[[str], bool] | None = None,
        session_shared: bool | None = None,
        solution_id: str | None = None,
        template_id: str | None = None,
        display_name_resolver: Callable[[str], str] | None = None,
        workspace_path_resolver: Callable[[str], Any] | None = None,
        workspace_watchable_resolver: Callable[[str], bool] | None = None,
        on_background_started: Callable[[str], None] | None = None,
        on_background_completed: Callable[[set[str]], None] | None = None,
        persist_turn_timing: Callable[[str, str, str, float], None] | None = None,
    ) -> None:
        self.sio = sio
        self.session_id = session_id
        self._is_session_shared = is_session_shared or (lambda _session_id: False)
        self._session_shared = session_shared
        self._solution_id = solution_id
        self._template_id = template_id
        self._display_name_resolver = display_name_resolver or (lambda name: name)
        self._workspace_path_resolver = workspace_path_resolver
        self._workspace_watchable_resolver = (
            workspace_watchable_resolver or (lambda _session_id: True)
        )
        self._on_background_started = on_background_started
        self._on_background_completed = on_background_completed
        self._persist_turn_timing = persist_turn_timing
        self.chat_started = False
        # Which run's `chat:end` we have already forwarded. A plain boolean
        # latched forever, so when a background completion reused this handler
        # to start a second run, that run's `chat:end` was dropped and the UI
        # stayed stuck on "running".
        self._ended_chat_run_id: str | None = None
        self._ended_without_run_id = False
        self.last_chat_end_payload: dict[str, Any] | None = None
        self._agent_board_file_op_offsets: dict[str, int] = {}
        self._agent_board_tool_call_arguments: dict[str, list[str]] = {}
        self._agent_board_partial_emit_at: dict[str, float] = {}
        self._agent_board_project_cache: dict[str, tuple[float, Any]] = {}
        # raw event 通道：main room 直接转发原始事件，不走 projection builder
        self._event_buffer: list[dict[str, Any]] = []
        self._pending_raw_events: list[dict[str, Any]] = []
        self._raw_event_flush_handle: asyncio.TimerHandle | None = None
        self._raw_emit_lock = asyncio.Lock()
        # Every event visible to a session room shares one FIFO chain.  The
        # chain is looked up lazily because a new SocketBridge is created for
        # each run; the registry then keeps a delayed terminal ordered with
        # the next run's newly-created bridge.
        self._ordered_emit_chain = _ordered_emit_chain_for(sio, session_id)
        self._raw_stream_sequence = 0
        self._partial_content_by_loop: dict[str, str] = {}
        self._response_done_loops: set[str] = set()
        self._turn_ids_by_loop: dict[str, str] = {}
        self._terminal_turn_ids: set[str] = set()
        self._first_token_delivery_by_turn: dict[str, float] = {}
        self._persisted_turn_timing: set[str] = set()
        self._pending_turn_timing: set[str] = set()
        self._timing_tasks: set[asyncio.Task[None]] = set()
        self._stream_attempt_by_loop: dict[str, int] = {}
        self._stream_attempt_by_turn: dict[str, int] = {}
        self._delivery_origin_by_sequence: dict[
            int, tuple[str, str, int, int]
        ] = {}

    @property
    def _ordered_emit_tail(self) -> asyncio.Task[None] | None:
        """Expose the current shared tail for diagnostics and tests."""
        chain = self._ordered_emit_chain
        return chain.tail if chain is not None else None

    def update_session_shared(self, shared: bool) -> None:
        """Keep the active bridge in sync with the session sharing setting."""
        self._session_shared = shared

    def _session_is_shared(self) -> bool:
        if self._session_shared is not None:
            return self._session_shared
        return self._is_session_shared(self.session_id)

    @property
    def chat_ended(self) -> bool:
        """Whether the most recent run has ended.

        Kept as a property so existing readers do not change; the underlying
        state is now per-run rather than a one-way latch.
        """
        return self._ended_chat_run_id is not None or self._ended_without_run_id

    def _already_ended(self, event: Event) -> bool:
        run_id = str(event.payload.get("chat_run_id") or "").strip()
        if run_id:
            return self._ended_chat_run_id == run_id
        # No run id: fall back to the old single-shot guard rather than
        # forwarding an unbounded number of terminal events.
        return self._ended_without_run_id

    def _mark_chat_ended(self, event: Event) -> None:
        run_id = str(event.payload.get("chat_run_id") or "").strip()
        if run_id:
            self._ended_chat_run_id = run_id
            self._ended_without_run_id = False
        else:
            self._ended_without_run_id = True

    def _reset_chat_end_guard(self) -> None:
        self._ended_chat_run_id = None
        self._ended_without_run_id = False

    def on_event(self, event: Event) -> None:
        if event.type == "chat:end" and self._already_ended(event):
            return
        session_id = event.session_id or self.session_id
        observe_chat_event(event.type, session_id, event.payload)
        if event.type == "chat:start":
            timing = event.payload.get("prestart_timing")
            if isinstance(timing, dict):
                for key, value in timing.items():
                    if key.endswith("_ms") and isinstance(value, int | float):
                        observe_stage_duration_ms(key.removesuffix("_ms"), float(value))
        if event.type == "llm:content:delta":
            observe_stream_delta(session_id, event.payload)
        if event.type == "user:message":
            # main room: forward as raw event
            self._forward_raw_event(event)
            return
        if event.type == "chat:start":
            self.chat_started = True
            # A new run reopens the gate: this handler is reused across runs
            # when a background completion wakes the session.
            self._reset_chat_end_guard()
            self._partial_content_by_loop.clear()
            self._response_done_loops.clear()
            self._delivery_origin_by_sequence.clear()
        elif event.type == "chat:end":
            self._mark_chat_ended(event)
            from .search_index_runtime import schedule_search_index_rebuild

            durable_index_request = schedule_search_index_rebuild(session_id)
            self.last_chat_end_payload = {
                **event.payload,
                "session_id": event.session_id or self.session_id,
            }
        elif event.type == "workspace:changed":
            self._schedule_workspace_watcher_rebind(session_id)
        elif event.type == "bg:started" and self._on_background_started is not None:
            task_id = str(event.payload.get("task_id") or "").strip()
            if task_id:
                self._on_background_started(task_id)
        elif event.type == "bg:tasks_completed" and self._on_background_completed is not None:
            raw_ids = event.payload.get("task_ids")
            task_ids = (
                {str(value).strip() for value in raw_ids if str(value).strip()}
                if isinstance(raw_ids, list)
                else set()
            )
            fallback_id = str(event.payload.get("task_id") or "").strip()
            if fallback_id:
                task_ids.add(fallback_id)
            if task_ids:
                self._on_background_completed(task_ids)

        if event.type == "llm:stream:reset":
            self._drop_agent_board_partial_state(session_id)
        self._track_response_content(event)
        if event.type == "chat:end":
            for active_loop_name in self._turn_ids_by_loop:
                self._persist_ready_turn_timing(active_loop_name)
        else:
            self._persist_ready_turn_timing(
                str(event.payload.get("loop_name") or "root")
            )
        self._maybe_emit_agent_board_file_op(event)

        if event.type in _FORWARDED_CONTROL_EVENTS:
            payload = (
                {**event.payload, "session_id": event.session_id}
                if event.session_id
                else dict(event.payload)
            )
            # raw subscribers must receive the final event batch before the typed
            # chat:end that closes their iterator.  The raw flush/terminal task
            # is added to the same FIFO chain below.
            if event.type != "chat:end":
                self._schedule_ordered_emit(
                    lambda: self._emit_control_event(event.type, payload),
                    name=f"control:{event.type}",
                )

        # main room: 转发原始事件，不走 projection builder
        if event.type == "chat:end":
            self._forward_incomplete_content()
        self._forward_raw_event(event)
        if event.type == "chat:end":
            self._flush_raw_events_then_chat_end(
                payload,
                durable_index_request=durable_index_request,
            )
            self._event_buffer.clear()

    def _schedule_workspace_watcher_rebind(self, session_id: str) -> None:
        if self._workspace_path_resolver is None:
            return
        if not self._workspace_watchable_resolver(session_id):
            return
        workspace_path = self._workspace_path_resolver(session_id)
        if not isinstance(workspace_path, Path):
            return
        from .workspace_watchers import rebind_active_workspace_watcher

        asyncio.create_task(
            rebind_active_workspace_watcher(session_id, workspace_path),
            name=f"workspace-watcher-rebind:{session_id}",
        )

    # --- Raw event forwarding (main room) ---

    def _track_response_content(self, event: Event) -> None:
        loop_name = str(event.payload.get("loop_name") or "root")
        if event.type == "loop:turn":
            turn_id = str(event.payload.get("turn_id") or "")
            self._turn_ids_by_loop[loop_name] = turn_id
            self._stream_attempt_by_loop[loop_name] = 0
            if turn_id:
                self._stream_attempt_by_turn[turn_id] = 0
        if event.type in {"loop:turn", "llm:stream:reset"}:
            self._partial_content_by_loop.pop(loop_name, None)
            self._response_done_loops.discard(loop_name)
            if event.type == "llm:stream:reset":
                turn_id = self._turn_ids_by_loop.get(loop_name, "")
                if turn_id:
                    self._first_token_delivery_by_turn.pop(turn_id, None)
                self._stream_attempt_by_loop[loop_name] = (
                    self._stream_attempt_by_loop.get(loop_name, 0) + 1
                )
                if turn_id:
                    self._stream_attempt_by_turn[turn_id] = (
                        self._stream_attempt_by_loop[loop_name]
                    )
        elif event.type == "llm:content:delta":
            self._partial_content_by_loop[loop_name] = (
                self._partial_content_by_loop.get(loop_name, "")
                + str(event.payload.get("content") or "")
            )
        elif event.type == "llm:response:done":
            self._response_done_loops.add(loop_name)
            turn_id = self._turn_ids_by_loop.get(loop_name, "")
            if turn_id:
                self._terminal_turn_ids.add(turn_id)
        elif event.type == "chat:end":
            self._terminal_turn_ids.update(
                turn_id for turn_id in self._turn_ids_by_loop.values() if turn_id
            )

    def _record_first_token_delivery(
        self,
        loop_name: str,
        turn_id: str,
        attempt: int,
        duration_ms: float,
    ) -> None:
        if not turn_id or turn_id in self._first_token_delivery_by_turn:
            return
        current_turn_id = self._turn_ids_by_loop.get(loop_name, "")
        if attempt != self._stream_attempt_by_turn.get(turn_id, 0):
            return
        if current_turn_id != turn_id and turn_id not in self._terminal_turn_ids:
            return
        self._first_token_delivery_by_turn[turn_id] = duration_ms
        payload = {
            "session_id": self.session_id,
            "loop_name": loop_name,
            "turn_id": turn_id,
            "first_token_delivery_ms": duration_ms,
        }
        asyncio.create_task(self.sio.emit("turn:timing", payload, room=self.session_id))
        if self._session_is_shared():
            asyncio.create_task(
                self.sio.emit(
                    "turn:timing", payload, room=shared_viewer_room(self.session_id)
                )
            )
        self._persist_ready_turn_timing(loop_name, turn_id)

    def _delivery_acknowledgement(
        self, origins: list[tuple[str, str, int, int]]
    ) -> Callable[..., None]:
        acknowledged = False

        def on_received(*_args: Any) -> None:
            nonlocal acknowledged
            if _args and isinstance(_args[0], dict) and _args[0].get("delivered") is False:
                return
            if acknowledged:
                return
            acknowledged = True
            received_ns = time.monotonic_ns()
            for loop_name, turn_id, origin_ns, attempt in origins:
                self._record_first_token_delivery(
                    loop_name,
                    turn_id,
                    attempt,
                    max(0, (received_ns - origin_ns) / 1_000_000),
                )

        return on_received

    def _persist_ready_turn_timing(
        self, loop_name: str, turn_id: str | None = None
    ) -> None:
        target_turn_id = turn_id or self._turn_ids_by_loop.get(loop_name, "")
        duration_ms = self._first_token_delivery_by_turn.get(target_turn_id)
        if (
            self._persist_turn_timing is None
            or not target_turn_id
            or duration_ms is None
            or target_turn_id not in self._terminal_turn_ids
            or target_turn_id in self._persisted_turn_timing
            or target_turn_id in self._pending_turn_timing
        ):
            return
        persist = self._persist_turn_timing
        self._pending_turn_timing.add(target_turn_id)

        async def write_timing() -> None:
            try:
                await asyncio.to_thread(
                    persist, self.session_id, loop_name, target_turn_id, duration_ms,
                )
            except Exception:
                logger.warning(
                    "failed to persist first-token delivery timing: session=%s turn=%s",
                    self.session_id, target_turn_id, exc_info=True,
                )
            else:
                self._persisted_turn_timing.add(target_turn_id)
            finally:
                self._pending_turn_timing.discard(target_turn_id)

        task = asyncio.create_task(write_timing(), name="history-turn-timing")
        self._timing_tasks.add(task)
        task.add_done_callback(self._timing_tasks.discard)

    def _forward_incomplete_content(self) -> None:
        for loop_name, content in self._partial_content_by_loop.items():
            if not content or loop_name in self._response_done_loops:
                continue
            self._queue_wire_event(
                {
                    "type": "llm:content:complete",
                    "payload": {"loop_name": loop_name, "content": content},
                }
            )

    def _queue_wire_event(self, wire: dict[str, Any]) -> None:
        self._raw_stream_sequence += 1
        wire["stream_sequence"] = self._raw_stream_sequence
        payload = wire.get("payload")
        if isinstance(payload, dict):
            origin_ns = payload.get("_provider_observed_monotonic_ns")
            if isinstance(origin_ns, int):
                loop_name = str(payload.get("loop_name") or "root")
                turn_id = self._turn_ids_by_loop.get(loop_name, "")
                self._delivery_origin_by_sequence[self._raw_stream_sequence] = (
                    loop_name,
                    turn_id,
                    origin_ns,
                    self._stream_attempt_by_loop.get(loop_name, 0),
                )
        self._event_buffer.append(wire)
        self._pending_raw_events.append(wire)

    def _forward_raw_event(self, event: Event) -> None:
        if event.type not in _RAW_FORWARDED_EVENTS:
            return
        for wire in self._to_wire_events(event):
            self._queue_wire_event(wire)
        # 原始事件统一进入短批次。过去非 delta 事件会立即冲刷，
        # 高频 tool-call 参数片段因此退化为“一事件一 emit”。
        self._schedule_raw_event_flush()

    def _to_wire_events(self, event: Event) -> list[dict[str, Any]]:
        wire = self._to_wire_event(event)
        if event.type != "tool:result:done":
            return [wire]
        payload = wire["payload"]
        content = payload.get("content", "")
        if (
            not isinstance(content, str)
            or len(json.dumps(content).encode("utf-8")) <= _TOOL_RESULT_CHUNK_BYTES
        ):
            return [wire]

        delta_payload = {
            key: payload[key]
            for key in ("loop_name", "tool_call_id")
            if key in payload
        }
        chunks = self._split_text_by_json_bytes(content, _TOOL_RESULT_CHUNK_BYTES)
        events = [
            {
                "type": "tool:result:delta",
                "payload": {
                    **delta_payload,
                    "content": chunk,
                    "content_from_done": True,
                    **({"content_reset": True} if index == 0 else {}),
                },
            }
            for index, chunk in enumerate(chunks)
        ]
        events.append(
            {
                "type": "tool:result:done",
                "payload": {**payload, "content": "", "content_from_deltas": True},
            }
        )
        return events

    @staticmethod
    def _split_text_by_json_bytes(content: str, limit: int) -> list[str]:
        chunks: list[str] = []
        start = 0
        while start < len(content):
            end = min(start + limit, len(content))
            if len(json.dumps(content[start:end]).encode("utf-8")) > limit:
                low = start + 1
                high = end
                while low < high:
                    middle = (low + high + 1) // 2
                    if len(json.dumps(content[start:middle]).encode("utf-8")) <= limit:
                        low = middle
                    else:
                        high = middle - 1
                end = low
            chunks.append(content[start:end])
            start = end
        return chunks

    def _to_wire_event(self, event: Event) -> dict[str, Any]:
        if event.type == "context:entry":
            payload = dict(event.payload)
            entry = payload.get("entry")
            if isinstance(entry, dict):
                safe_entry = {
                    key: entry[key]
                    for key in ("id", "kind", "loop_name")
                    if key in entry
                }
                source = entry.get("source")
                if isinstance(source, dict):
                    safe_entry["source"] = {
                        key: source[key]
                        for key in ("kind", "form", "key", "version")
                        if key in source
                    }
                message = entry.get("message")
                if isinstance(message, dict):
                    safe_entry["message"] = {
                        key: message[key]
                        for key in ("role", "content")
                        if key in message
                    }
                data = entry.get("data")
                if isinstance(data, dict):
                    safe_entry["data"] = {
                        key: data[key]
                        for key in (
                            "contribution_name",
                            "order",
                            "action",
                            "revision",
                            "display",
                        )
                        if key in data
                    }
                payload["entry"] = safe_entry
            return {"type": event.type, "payload": payload}
        if event.type == "llm:content:delta":
            # Keep the BA-side observation clock beside the exact text delivered
            # to SDK consumers.  Durations (rather than absolute timestamps) are
            # compared, so the load-test container does not need a synchronized
            # monotonic clock.  A private field avoids presenting this as product
            # data while still making per-chat stream fidelity measurable.
            payload = dict(event.payload)
            payload["_ba_observed_monotonic_ns"] = time.monotonic_ns()
            return {"type": event.type, "payload": payload}
        if event.type in (
            "llm:tool_call:created",
            "llm:tool_call:arguments:delta",
            "tool:approval:required",
        ):
            payload = dict(event.payload)
            tool_name = self._tool_name_from_event_payload(payload)
            if tool_name:
                payload["display_name"] = self._display_name_resolver(tool_name)
            return {"type": event.type, "payload": payload}
        if event.type == "llm:response:done":
            payload = dict(event.payload)
            tool_calls = payload.get("tool_calls")
            if isinstance(tool_calls, list):
                enriched: list[dict[str, Any]] = []
                for tc in tool_calls:
                    if not isinstance(tc, dict):
                        enriched.append(tc)
                        continue
                    tc = dict(tc)
                    fn = tc.get("function")
                    name = str(fn.get("name") or "") if isinstance(fn, dict) else ""
                    if name:
                        tc["display_name"] = self._display_name_resolver(name)
                    enriched.append(tc)
                payload["tool_calls"] = enriched
            return {"type": event.type, "payload": payload}
        if event.type == "tool:result:done":
            payload = dict(event.payload)
            raw_content = payload.get("content", "")
            if isinstance(raw_content, str):
                sanitized, _ = _extract_tool_ui_payload(raw_content)
                sanitized, _ = _extract_tool_bridge_payload(sanitized)
                payload["content"] = sanitized
            return {"type": event.type, "payload": payload}
        return {"type": event.type, "payload": event.payload}

    def _flush_raw_events(self) -> None:
        if self._raw_event_flush_handle is not None:
            self._raw_event_flush_handle.cancel()
            self._raw_event_flush_handle = None
        if not self._pending_raw_events:
            return
        pending = self._pending_raw_events
        self._pending_raw_events = []
        self._schedule_ordered_emit(
            lambda: self._emit_raw_events(pending),
            name="raw-events",
        )

    async def _emit_control_event(
        self, event_type: str, payload: dict[str, Any]
    ) -> None:
        """Emit one typed control event to every applicable session room."""
        async with self._raw_emit_lock:
            await self.sio.emit(event_type, payload, room=self.session_id)
            if event_type in _VIEWER_CONTROL_EVENTS and self._session_is_shared():
                await self.sio.emit(
                    event_type,
                    payload,
                    room=shared_viewer_room(self.session_id),
                )
            # Status subscribers do not consume turn projections. Deliver only
            # task endings, without forwarding token/tool streams or replay.
            if event_type in {"agent:end", "bg:tasks_completed"} and not (
                event_type == "agent:end" and payload.get("run_status") in {"paused", "cancelled", "interrupted"}
            ):
                is_agent = event_type == "agent:end"
                task_ids = payload.get("task_ids", [])
                count = payload.get("count", len(task_ids) if isinstance(task_ids, list) else 0)
                notification = {
                    "session_id": self.session_id,
                    "notification_type": event_type,
                    "status": (
                        ("error" if payload.get("ok") is False else "done")
                        if is_agent else _background_task_status(payload)
                    ),
                    "title": (
                        str(payload.get("description") or "子任务已结束")
                        if is_agent else f"后台任务已结束（{count}）"
                    ),
                    "detail": payload.get("error") if is_agent else None,
                }
                await self.sio.emit("system:notification", notification, room=status_room(self.session_id))
            if event_type in _STATUS_ROOM_EVENTS:
                await self.sio.emit(
                    event_type,
                    payload,
                    room=status_room(self.session_id),
                )

    def _schedule_ordered_emit(
        self,
        operation: Callable[[], Awaitable[None]],
        *,
        name: str,
    ) -> asyncio.Task[None]:
        """Append an emission operation to this bridge's per-session FIFO.

        A failed emission must not poison the chain: later terminal/control
        events still need to be delivered.  Each operation that touches the
        socket itself takes ``_raw_emit_lock`` so direct replay remains
        mutually exclusive with the chain.
        """
        chain = self._ordered_emit_chain
        previous = chain.tail

        async def run() -> None:
            # Keep the registry entry alive until this operation completes,
            # even if the run's bridge is removed from the active map first.
            _ = chain
            if previous is not None:
                try:
                    await previous
                except asyncio.CancelledError:
                    raise
                except Exception:
                    # The previous operation already logged its own failure;
                    # preserve FIFO progress for this operation.
                    pass
            try:
                await operation()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning("ordered socket emission failed: %s", name, exc_info=True)

        task = asyncio.create_task(run(), name=f"socket-bridge:{name}")
        chain.tail = task

        def clear_tail(done: asyncio.Task[None]) -> None:
            if chain.tail is done:
                chain.tail = None
                # Keep the chain in the weak registry while this bridge is
                # still alive: a late event from the old run must share it
                # with a newly-created bridge. Once all bridges release it,
                # WeakValueDictionary removes the session entry.

        task.add_done_callback(clear_tail)
        return task

    def _raw_event_frames(
        self, events: list[dict[str, Any]]
    ) -> list[tuple[dict[str, Any], int]]:
        """把原始事件切成不超过帧上限的批次，并附带每批的序列化字节数。

        每个事件只序列化一次，批次体积由各事件的编码长度累加得出。早先的写法是
        每追加一个事件就把整个批次重新 dumps 一遍，一个 512KB 批次能装约 3200 条
        delta，于是同一批数据被序列化了约 3200 次——有效吞吐只有 0.4 MB/s。一次
        长会话的 replay 就能把事件循环独占几分钟，服务对所有用户停止响应（#1578）。
        """
        if not events:
            return []
        envelope = len(
            json.dumps(
                {"session_id": self.session_id, "events": []}, separators=(",", ":")
            ).encode("utf-8")
        )
        frames: list[tuple[dict[str, Any], int]] = []
        batch: list[dict[str, Any]] = []
        used = envelope
        for event in events:
            size = len(json.dumps(event, separators=(",", ":")).encode("utf-8"))
            # 批次里每多一个事件，JSON 数组就多一个分隔逗号
            extra = size + (1 if batch else 0)
            # batch 为空时无条件收下：单个事件本身超限也必须独占一帧，不能被丢弃
            if batch and used + extra > _RAW_SOCKET_PAYLOAD_LIMIT:
                frames.append(({"session_id": self.session_id, "events": batch}, used))
                batch = [event]
                used = envelope + size
            else:
                batch.append(event)
                used += extra
        if batch:
            frames.append(({"session_id": self.session_id, "events": batch}, used))
        return frames

    async def _emit_raw_events(self, events: list[dict[str, Any]]) -> None:
        async with self._raw_emit_lock:
            await self._emit_routed_events(events)

    @staticmethod
    def _is_token_overlay_event(event: dict[str, Any]) -> bool:
        payload = event.get("payload")
        if (
            event.get("type") == "tool:result:delta"
            and isinstance(payload, dict)
            and payload.get("content_from_done") is True
        ):
            return False
        return str(event.get("type") or "") in _TOKEN_OVERLAY_EVENTS

    def _route_segments(
        self, events: list[dict[str, Any]]
    ) -> list[tuple[bool, list[dict[str, Any]]]]:
        segments: list[tuple[bool, list[dict[str, Any]]]] = []
        for event in events:
            token_overlay = self._is_token_overlay_event(event)
            if segments and segments[-1][0] == token_overlay:
                segments[-1][1].append(event)
            else:
                segments.append((token_overlay, [event]))
        return segments

    async def _emit_routed_events(self, events: list[dict[str, Any]]) -> None:
        shared = self._session_is_shared()
        for token_overlay, segment in self._route_segments(events):
            owner_room = token_room(self.session_id) if token_overlay else self.session_id
            viewer_room = (
                shared_viewer_token_room(self.session_id)
                if token_overlay
                else shared_viewer_room(self.session_id)
            )
            for payload, size in self._raw_event_frames(segment):
                observe_socket_emit("turn:events", size)
                origins = [
                    origin
                    for event in payload["events"]
                    if isinstance(event.get("stream_sequence"), int)
                    and (
                        origin := self._delivery_origin_by_sequence.get(
                            event["stream_sequence"], None
                        )
                    )
                    is not None
                ]
                if origins:
                    await self.sio.emit(
                        "turn:events",
                        payload,
                        room=owner_room,
                        callback=self._delivery_acknowledgement(origins),
                    )
                else:
                    await self.sio.emit("turn:events", payload, room=owner_room)
            if shared:
                for payload, _size in self._raw_event_frames(
                    self._viewer_safe_events(segment)
                ):
                    await self.sio.emit("turn:events", payload, room=viewer_room)

    @staticmethod
    def _viewer_safe_events(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
        safe_events: list[dict[str, Any]] = []
        for event in events:
            payload = event.get("payload")
            if event.get("type") != "context:entry" or not isinstance(payload, dict):
                safe_events.append(event)
                continue
            entry = payload.get("entry")
            if not isinstance(entry, dict) or "message" not in entry:
                safe_events.append(event)
                continue
            safe_entry = dict(entry)
            safe_entry.pop("message", None)
            safe_events.append(
                {**event, "payload": {**payload, "entry": safe_entry}}
            )
        return safe_events

    def _flush_raw_events_then_chat_end(
        self,
        terminal: dict[str, Any],
        *,
        durable_index_request: Awaitable[None] | None = None,
    ) -> None:
        """Emit the final raw batch before the terminal control event.

        ``chat:end`` is the completion boundary consumed by clients. Await the
        file-index invalidation task before crossing it, otherwise a subsequent
        Go search can observe stale file rows while the old marker still says
        the projection is complete.
        """
        if self._raw_event_flush_handle is not None:
            self._raw_event_flush_handle.cancel()
            self._raw_event_flush_handle = None
        pending = self._pending_raw_events
        self._pending_raw_events = []
        shared = self._session_is_shared()

        async def emit_ordered() -> None:
            async with self._raw_emit_lock:
                if durable_index_request is not None:
                    try:
                        await durable_index_request
                    except asyncio.CancelledError:
                        raise
                    except Exception:
                        # The scheduling helper is best-effort. If the marker
                        # could not be persisted, still deliver the terminal
                        # event; startup reconciliation will retry it.
                        logger.debug(
                            "search index invalidation did not complete before chat:end",
                            exc_info=True,
                        )
                await self._emit_routed_events(pending)
                await self.sio.emit("chat:end", terminal, room=self.session_id)
                if shared:
                    await self.sio.emit(
                        "chat:end",
                        terminal,
                        room=shared_viewer_room(self.session_id),
                    )
                await self.sio.emit(
                    "chat:end",
                    terminal,
                    room=status_room(self.session_id),
                )

        self._schedule_ordered_emit(emit_ordered, name="chat-end")

    def _schedule_raw_event_flush(self) -> None:
        if self._raw_event_flush_handle is not None:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._raw_event_flush_handle = loop.call_later(
            _RAW_EVENT_FLUSH_INTERVAL, self._flush_raw_events
        )

    def get_event_buffer(self) -> list[dict[str, Any]]:
        """返回当前 streaming turn 的事件缓冲区，供 subscribe 时 replay。"""
        return list(self._event_buffer)

    def get_event_frames(self) -> list[tuple[dict[str, Any], int]]:
        """Return frame-safe batches for replaying the active turn."""
        return self._raw_event_frames(self.get_event_buffer())

    async def replay_and_subscribe(
        self, sid: str, room: str, *, stream_tokens: bool = True
    ) -> bool:
        """Replay the active turn before atomically joining its live room."""
        # Let a flush task that was already scheduled enter the lock first. Any
        # events still pending once we own the lock are covered by the replay
        # snapshot and must not be broadcast again after this socket joins.
        await asyncio.sleep(0)
        tail = self._ordered_emit_tail
        if tail is not None:
            try:
                await asyncio.shield(tail)
            except asyncio.CancelledError:
                raise
            except Exception:
                # Ordered tasks log failures and continue the chain; replay
                # should still be allowed to join the live room.
                pass
        async with self._raw_emit_lock:
            if not await self.sio.is_connected(sid, "/"):
                return False
            if self._raw_event_flush_handle is not None:
                self._raw_event_flush_handle.cancel()
                self._raw_event_flush_handle = None
            pending = self._pending_raw_events
            self._pending_raw_events = []
            overlay_room = (
                shared_viewer_token_room(self.session_id)
                if room == shared_viewer_room(self.session_id)
                else token_room(self.session_id)
            )
            await self.sio.leave_room(sid, room)
            await self.sio.leave_room(sid, overlay_room)
            await self._emit_routed_events(pending)
            replay_events = [
                event
                for event in self.get_event_buffer()
                if stream_tokens or not self._is_token_overlay_event(event)
            ]
            if room == shared_viewer_room(self.session_id):
                replay_events = self._viewer_safe_events(replay_events)
            # A long active run can contain many token events. Preparing its
            # replay must not monopolize the worker's event loop.
            frames = await asyncio.to_thread(self._raw_event_frames, replay_events)
            for event_payload, _ in frames:
                if not await self.sio.is_connected(sid, "/"):
                    return False
                origins = [
                    origin
                    for event in event_payload["events"]
                    if isinstance(event.get("stream_sequence"), int)
                    and (
                        origin := self._delivery_origin_by_sequence.get(
                            event["stream_sequence"], None
                        )
                    )
                    is not None
                ]
                replay_payload = {**event_payload, "replayed": True}
                if origins and room != shared_viewer_room(self.session_id):
                    await self.sio.emit(
                        "turn:events",
                        replay_payload,
                        to=sid,
                        callback=self._delivery_acknowledgement(origins),
                    )
                else:
                    await self.sio.emit("turn:events", replay_payload, to=sid)
            if not await self.sio.is_connected(sid, "/"):
                return False
            await self.sio.enter_room(sid, room)
            if stream_tokens:
                await self.sio.enter_room(sid, overlay_room)
            return True

    @staticmethod
    def _tool_name_from_event_payload(payload: dict[str, Any]) -> str:
        function = payload.get("function")
        if isinstance(function, dict):
            return str(function.get("name") or "")
        return str(payload.get("tool_name") or payload.get("name") or "")

    def _get_agent_board_project(self, session_id: str) -> Any | None:
        now = time.monotonic()
        cached = self._agent_board_project_cache.get(session_id)
        if cached is not None and now - cached[0] < _AGENT_BOARD_PROJECT_CACHE_TTL_SECONDS:
            return cached[1]
        from blade_agent.server.deps import get_agent_board_store

        project = get_agent_board_store().get_by_session(session_id)
        self._agent_board_project_cache[session_id] = (now, project)
        return project

    def _maybe_emit_agent_board_file_op(self, event: Event) -> None:
        if event.type not in _AGENT_BOARD_FILE_OP_EVENTS:
            return
        session_id = event.session_id or self.session_id
        if not self._workspace_watchable_resolver(session_id):
            return
        try:
            from blade_agent.server.routes._agent_board_projection import (
                agent_board_project_room,
            )

            project = self._get_agent_board_project(session_id)
            if project is None:
                return
            if event.type in (
                "llm:tool_call:created",
                "llm:tool_call:arguments:delta",
            ):
                payloads = self._agent_board_file_op_payloads_from_partial(event, project)
            else:
                payloads = self._agent_board_file_op_payloads_from_response(event)
            if not payloads:
                return
            for payload in payloads:
                payload["project_id"] = project.id
                if payload.get("is_final"):
                    final_content = _read_agent_board_final_content(project, payload)
                    if final_content is not None:
                        payload["final_content"] = final_content
                asyncio.create_task(
                    self.sio.emit(
                        "agent-board:file-op",
                        payload,
                        room=agent_board_project_room(project.id),
                    )
                )
        except Exception:
            return

    def _agent_board_file_op_payloads_from_partial(
        self, event: Event, project: Any
    ) -> list[dict[str, Any]]:
        raw_arguments = self._accumulated_partial_arguments(event)
        if raw_arguments is None:
            return []
        payload = _file_op_payload_from_event(
            _event_with_tool_arguments(event, raw_arguments),
            self.session_id,
        )
        if payload is None:
            return []
        action = str(payload.get("action") or "")
        partial_path = _extract_json_string_field_complete(raw_arguments, ("file_path", "path"))
        if not partial_path:
            return []
        payload["file_path"] = partial_path
        if not _agent_board_path_ready_for_partial(project, payload):
            return []
        content = _partial_file_op_content_preview(action, raw_arguments)
        if not content:
            return []
        key = _file_op_offset_key(payload)
        previous_len = self._agent_board_file_op_offsets.get(key, 0)
        if len(content) <= previous_len:
            return []
        self._agent_board_file_op_offsets[key] = len(content)
        payload["content_preview"] = content[previous_len:]
        # 偏移为 0 时这一片就是完整内容，语义是"替换"而不是"追加"，与 is_final 那条
        # 路径保持一致。断流重试清空偏移后，前端可能还留着上一次尝试的同 key 预览，
        # 只有替换语义才能盖掉它；固定发 True 会让两次内容拼在一起。
        payload["content_delta"] = previous_len > 0
        payload["is_final"] = False
        return [payload]

    def _accumulated_partial_arguments(self, event: Event) -> str | None:
        """累积流式 tool call 参数 delta，按合并窗口返回完整参数串。

        节流窗口内只做 O(1) 的分片累积并返回 None（跳过 JSON 解析和
        partial 字段扫描），到点才拼接返回，供构建 file-op 预览。
        非文件操作工具直接跳过，不浪费累积。
        """
        arguments_delta = event.payload.get("arguments_delta")
        if not isinstance(arguments_delta, str):
            return None
        function = event.payload.get("function")
        raw_name = str(function.get("name") or "") if isinstance(function, dict) else ""
        if raw_name.split(":", 1)[-1] not in _FILE_OP_ACTIONS:
            return None
        key = _tool_call_delta_key(event.payload, event.session_id or self.session_id)
        parts = self._agent_board_tool_call_arguments.setdefault(key, [])
        parts.append(arguments_delta)
        now = time.monotonic()
        if now - self._agent_board_partial_emit_at.get(key, 0.0) < _AGENT_BOARD_PARTIAL_EMIT_INTERVAL:
            return None
        self._agent_board_partial_emit_at[key] = now
        return "".join(parts)

    def _agent_board_file_op_payloads_from_response(self, event: Event) -> list[dict[str, Any]]:
        payloads = _file_op_payloads_from_response(event, self.session_id, include_empty=True)
        final_payloads: list[dict[str, Any]] = []
        for payload in payloads:
            key = _file_op_offset_key(payload)
            full_content = str(payload.get("content_preview") or "")
            previous_len = self._agent_board_file_op_offsets.pop(key, 0)
            if not full_content and previous_len <= 0:
                continue
            payload["content_preview"] = full_content[previous_len:]
            payload["content_delta"] = previous_len > 0
            payload["is_final"] = True
            final_payloads.append(payload)
        self._clear_partial_argument_accumulators(event)
        return final_payloads

    def _drop_agent_board_partial_state(self, session_id: str) -> None:
        """断流重试丢弃上一次尝试的 tool call，Agent Board 的累积器必须跟着丢。

        参数累积器的键是 f"{session_id}:{index}"，失败尝试没有 `llm:response:done`
        来清理它；重试的同 index 参数会拼到上一次的碎片后面，面板拿到的是拼接出来的
        非法 JSON。偏移表同理会让重试的第一段预览被按旧长度截掉。
        键里没有 loop 维度（与既有累积逻辑一致），所以按 session 前缀整体清理。
        """
        prefix = f"{session_id}:"
        for key in [key for key in self._agent_board_tool_call_arguments if key.startswith(prefix)]:
            self._agent_board_tool_call_arguments.pop(key, None)
            self._agent_board_partial_emit_at.pop(key, None)
        for key in [key for key in self._agent_board_file_op_offsets if key.startswith(prefix)]:
            self._agent_board_file_op_offsets.pop(key, None)

    def _clear_partial_argument_accumulators(self, event: Event) -> None:
        tool_calls = event.payload.get("tool_calls")
        if not isinstance(tool_calls, list):
            return
        session_id = event.session_id or self.session_id
        for index in range(len(tool_calls)):
            key = f"{session_id}:{index}"
            self._agent_board_tool_call_arguments.pop(key, None)
            self._agent_board_partial_emit_at.pop(key, None)

def _parse_tool_arguments(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    if not isinstance(value, str):
        return {}
    try:
        parsed = json.loads(value)
    except Exception:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _event_with_tool_arguments(event: Event, arguments: str) -> Event:
    payload = dict(event.payload)
    function = payload.get("function")
    next_function = dict(function) if isinstance(function, dict) else {}
    next_function["arguments"] = arguments
    payload["function"] = next_function
    return Event(
        type=event.type,
        payload=payload,
        timestamp=event.timestamp,
        session_id=event.session_id,
    )


def _tool_call_delta_key(payload: dict[str, Any], session_id: str) -> str:
    # 注意 index=0 是最常见的第一个 tool call，不能用 `or ""` 把它折叠成空串，
    # 否则与 response:done 清理时的 f"{session_id}:{index}" 键对不上，累积器泄漏。
    index = payload.get("index")
    return f"{session_id}:{'' if index is None else index}"


def _file_op_payload_from_event(event: Event, fallback_session_id: str) -> dict[str, Any] | None:
    payload = event.payload
    raw_name = str(payload.get("name") or payload.get("tool_name") or "")
    function = payload.get("function")
    if not raw_name and isinstance(function, dict):
        raw_name = str(function.get("name") or "")
    action = raw_name.split(":", 1)[-1]
    if action not in _FILE_OP_ACTIONS:
        return None

    raw_arguments: Any = payload.get("arguments")
    if raw_arguments is None and isinstance(function, dict):
        raw_arguments = function.get("arguments")
    args = _parse_tool_arguments(raw_arguments)
    file_path = str(
        args.get("file_path")
        or args.get("path")
        or args.get("glob")
        or args.get("pattern")
        or "."
    ).strip()
    if not file_path:
        file_path = "."
    return {
        "project_id": 0,
        "session_id": event.session_id or fallback_session_id,
        "tool_call_id": str(payload.get("id") or payload.get("tool_call_id") or ""),
        "action": action,
        "file_path": file_path,
        "description": str(args.get("description") or "").strip(),
        "content_preview": _file_op_content_preview(action, args),
        "created_at": event.timestamp.isoformat(),
    }


def _file_op_payloads_from_response(
    event: Event,
    fallback_session_id: str,
    *,
    include_empty: bool = False,
) -> list[dict[str, Any]]:
    tool_calls = event.payload.get("tool_calls")
    if not isinstance(tool_calls, list):
        return []
    payloads: list[dict[str, Any]] = []
    for tool_call in tool_calls:
        if not isinstance(tool_call, dict):
            continue
        payload = _file_op_payload_from_event(
            Event(
                type="llm:tool_call:created",
                payload=tool_call,
                timestamp=event.timestamp,
                session_id=event.session_id,
            ),
            fallback_session_id,
        )
        if payload is not None and (include_empty or payload.get("content_preview")):
            payloads.append(payload)
    return payloads


def _file_op_offset_key(payload: dict[str, Any]) -> str:
    return ":".join(
        [
            str(payload.get("session_id") or ""),
            str(payload.get("tool_call_id") or ""),
            str(payload.get("action") or ""),
        ]
    )


def _file_op_content_preview(action: str, args: dict[str, Any]) -> str:
    if action == "Write":
        content = args.get("content")
        return _truncate_content_preview(content if isinstance(content, str) else "")
    if action in {"Edit", "MultiEdit"}:
        edits = args.get("edits")
        if not isinstance(edits, list):
            return ""
        chunks: list[str] = []
        for index, edit in enumerate(edits, start=1):
            if not isinstance(edit, dict):
                continue
            old_text = edit.get("old_text")
            new_text = edit.get("new_text")
            if not isinstance(new_text, str):
                continue
            if isinstance(old_text, str) and old_text:
                chunks.append(f"# edit {index}\n{_format_diff_block('-', old_text)}\n{_format_diff_block('+', new_text)}")
            elif new_text:
                chunks.append(f"# edit {index}\n{_format_diff_block('+', new_text)}")
        return _truncate_content_preview("\n".join(chunks))
    return ""


def _read_agent_board_final_content(project: Any, payload: dict[str, Any]) -> str | None:
    if str(payload.get("action") or "") not in _FILE_OP_ACTIONS:
        return None
    file_path = str(payload.get("file_path") or "").strip()
    if not file_path:
        return None
    try:
        resolved = _resolve_agent_board_payload_path(project, file_path)
        if resolved is None:
            return None
        if not resolved.is_file():
            return None
        with resolved.open("r", encoding="utf-8", errors="replace") as file:
            return _truncate_content_preview(file.read(_FILE_OP_CONTENT_PREVIEW_LIMIT + 1))
    except Exception:
        return None


def _agent_board_path_ready_for_partial(project: Any, payload: dict[str, Any]) -> bool:
    action = str(payload.get("action") or "")
    file_path = str(payload.get("file_path") or "").strip()
    resolved = _resolve_agent_board_payload_path(project, file_path)
    if resolved is None:
        return False
    if action in {"Edit", "MultiEdit"}:
        return resolved.is_file()
    if action == "Write":
        return resolved.is_file() if resolved.exists() else resolved.parent.is_dir()
    return False


def _resolve_agent_board_payload_path(project: Any, file_path: str) -> Path | None:
    if not file_path:
        return None
    try:
        from blade_agent.server.routes.agent_board import _get_user_home_or_raise, _resolve_dir_path

        user_home = _get_user_home_or_raise(str(project.user_id))
        project_root = _resolve_dir_path(str(project.workspace_path), user_home).resolve()
        requested = Path(file_path)
        if requested.is_absolute():
            resolved = _resolve_dir_path(file_path, user_home).resolve()
        else:
            resolved = (project_root / requested).resolve()
        if resolved != project_root and project_root not in resolved.parents:
            return None
        return resolved
    except Exception:
        return None


def _partial_file_op_content_preview(action: str, raw_arguments: str) -> str:
    if action == "Write":
        content = _extract_json_string_field_partial(raw_arguments, ("content",))
        return _truncate_content_preview(content)
    if action in {"Edit", "MultiEdit"}:
        return _truncate_content_preview(_partial_edit_preview(raw_arguments))
    return ""


def _partial_edit_preview(raw_arguments: str) -> str:
    old_values = _extract_all_json_string_field_partials(raw_arguments, "old_text")
    new_values = _extract_all_json_string_field_partials(raw_arguments, "new_text")
    chunks: list[str] = []
    for index, new_text in enumerate(new_values, start=1):
        if not new_text:
            continue
        old_text = old_values[index - 1] if index - 1 < len(old_values) else ""
        if old_text:
            chunks.append(f"# edit {index}\n{_format_diff_block('-', old_text)}\n{_format_diff_block('+', new_text)}")
        else:
            chunks.append(f"# edit {index}\n{_format_diff_block('+', new_text)}")
    return "\n".join(chunks)


def _format_diff_block(prefix: str, text: str) -> str:
    lines = text.replace("\r\n", "\n").split("\n")
    return "\n".join(f"{prefix} {line}" for line in lines)


def _extract_json_string_field_partial(raw: str, names: tuple[str, ...]) -> str:
    for name in names:
        values = _extract_all_json_string_field_partials(raw, name)
        if values:
            return values[-1]
    return ""


def _extract_json_string_field_complete(raw: str, names: tuple[str, ...]) -> str:
    for name in names:
        values = _extract_all_json_string_fields(raw, name, require_closed=True)
        if values:
            return values[-1]
    return ""


def _extract_all_json_string_field_partials(raw: str, name: str) -> list[str]:
    return _extract_all_json_string_fields(raw, name, require_closed=False)


def _extract_all_json_string_fields(raw: str, name: str, *, require_closed: bool) -> list[str]:
    marker = f'"{name}"'
    values: list[str] = []
    search_from = 0
    while True:
        marker_index = raw.find(marker, search_from)
        if marker_index < 0:
            return values
        colon_index = raw.find(":", marker_index + len(marker))
        if colon_index < 0:
            return values
        quote_index = raw.find('"', colon_index + 1)
        if quote_index < 0:
            return values
        value, closed = _read_json_string(raw, quote_index + 1)
        if closed or not require_closed:
            values.append(value)
        search_from = quote_index + 1


def _read_json_string(raw: str, start: int) -> tuple[str, bool]:
    chars: list[str] = []
    index = start
    while index < len(raw):
        char = raw[index]
        if char == '"':
            return "".join(chars), True
        if char != "\\":
            chars.append(char)
            index += 1
            continue
        if index + 1 >= len(raw):
            return "".join(chars), False
        escaped = raw[index + 1]
        if escaped == "n":
            chars.append("\n")
        elif escaped == "r":
            chars.append("\r")
        elif escaped == "t":
            chars.append("\t")
        elif escaped in {'"', "\\", "/"}:
            chars.append(escaped)
        elif escaped == "u" and index + 5 < len(raw):
            code = raw[index + 2 : index + 6]
            try:
                chars.append(chr(int(code, 16)))
            except ValueError:
                pass
            index += 4
        else:
            chars.append(escaped)
        index += 2
    return "".join(chars), False


def _truncate_content_preview(content: str) -> str:
    normalized = content.replace("\r\n", "\n").strip()
    if len(normalized) <= _FILE_OP_CONTENT_PREVIEW_LIMIT:
        return normalized
    return f"{normalized[:_FILE_OP_CONTENT_PREVIEW_LIMIT]}…"
