"""Bridge: Engine EventHandler -> Socket.IO room emitter."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import socketio

from blade_agent.core.events import Event, EventHandler
from blade_agent.host.projections import PatchEnvelope, ProjectionBuilder, TurnProjection
from blade_agent.host.projections.builder import STREAM_DELTA_FLUSH_INTERVAL
from blade_agent.host.projections.types import ContentBlock

_FORWARDED_CONTROL_EVENTS = frozenset(
    {
        "artifact:created",
        "artifact:updated",
        "bg:started",
        "bg:tasks_completed",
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
_VIEWER_CONTROL_EVENTS = frozenset({"chat:start", "chat:end", "session:rewind"})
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
        "llm:tool_call:created",
        "llm:response:done",
        "tool:result:done",
        "tool:approval:required",
        "loop:child_pause",
        "loop:ask_user_answer",
        "chat:end",
        *_COMPACTION_EVENTS,
    }
)
_FILE_OP_ACTIONS = frozenset({"Write", "Edit", "MultiEdit"})
_FILE_OP_CONTENT_PREVIEW_LIMIT = 200_000
_AGENT_BOARD_FILE_OP_EVENTS = frozenset({"llm:tool_call:created", "llm:response:done"})
# session -> agent-board project 的归属在会话生命周期内基本不变，但存在
# 会话运行中被挂到项目上的场景，所以缓存带 TTL 而不是永久缓存。
_AGENT_BOARD_PROJECT_CACHE_TTL_SECONDS = 30.0


def shared_viewer_room(session_id: str) -> str:
    return f"{session_id}:shared"


def status_room(session_id: str) -> str:
    return f"{session_id}:status"


def create_socket_bridge(
    sio: socketio.AsyncServer,
    engine: Any,
    session_id: str,
) -> "SocketBridge":
    """Create the standard Socket.IO projection bridge for a session run."""
    def sequence_provider() -> int:
        return engine.session_manager.next_sequence(session_id)

    projection_builder = ProjectionBuilder(
        engine.display_name_for_tool,
        sequence_provider=sequence_provider,
    )
    viewer_projection_builder = ProjectionBuilder(
        engine.display_name_for_tool,
        sequence_provider=sequence_provider,
    )
    session_manager = getattr(engine, "session_manager", None)
    history_store_factory = getattr(session_manager, "history_store", None)
    if callable(history_store_factory):
        history_store = history_store_factory(session_id)
        projection_builder.bootstrap(history_store)  # type: ignore[arg-type]
        viewer_projection_builder.bootstrap(history_store)  # type: ignore[arg-type]
    session = engine.get_session(session_id)
    return SocketBridge(
        sio,
        session_id,
        projection_builder=projection_builder,
        viewer_projection_builder=viewer_projection_builder,
        is_session_shared=lambda sid: bool(
            (shared_session := engine.get_session(sid)) and shared_session.shared
        ),
        solution_id=getattr(session, "solution_id", None),
        template_id=getattr(session, "template_id", None),
    )


class SocketBridge(EventHandler):
    """Implements EventHandler protocol, emits events to a Socket.IO room."""

    def __init__(
        self,
        sio: socketio.AsyncServer,
        session_id: str,
        *,
        projection_builder: ProjectionBuilder | None = None,
        viewer_projection_builder: ProjectionBuilder | None = None,
        is_session_shared: Callable[[str], bool] | None = None,
        solution_id: str | None = None,
        template_id: str | None = None,
    ) -> None:
        self.sio = sio
        self.session_id = session_id
        self._projection_builder = projection_builder or ProjectionBuilder()
        self._viewer_projection_builder = viewer_projection_builder or ProjectionBuilder()
        self._is_session_shared = is_session_shared or (lambda _session_id: False)
        self._solution_id = solution_id
        self._template_id = template_id
        self.chat_started = False
        self.chat_ended = False
        self._agent_board_file_op_offsets: dict[str, int] = {}
        self._agent_board_tool_call_arguments: dict[str, list[str]] = {}
        self._agent_board_partial_emit_at: dict[str, float] = {}
        # session_id -> (查询时间, project 或 None)。流式 tool call 的每个参数
        # delta 都会触发一次 agent-board 归属检查，必须缓存住（含 None 结果），
        # 否则高并发下事件循环会被 per-delta 的 SQLite 查询占满（#1132）。
        self._agent_board_project_cache: dict[str, tuple[float, Any]] = {}
        # 流式 delta 节流后的尾部冲刷定时器（#1142）：窗口内被压下的最后一批
        # delta 由它补发，保证 LLM 流式停顿时前端不停留在旧内容上。
        self._stream_flush_handle: asyncio.TimerHandle | None = None

    def _emit_user_turn(self, entry_id: str, display_text: str) -> None:
        """Emit a completed user turn so the frontend displays the message immediately."""
        projection = TurnProjection(
            id=entry_id,
            sequence=self._projection_builder._next_sequence(),
            turn_id=entry_id,
            loop_id="root",
            role="user",
            status="completed",
            blocks=[ContentBlock(type="text", content=display_text)] if display_text else [],
        )
        payload = projection.model_dump(mode="json")
        payload["session_id"] = self.session_id
        payload["solution_id"] = self._solution_id
        payload["template_id"] = self._template_id
        asyncio.create_task(self.sio.emit("turn:end", payload, room=self.session_id))
        if self._is_session_shared(self.session_id):
            asyncio.create_task(
                self.sio.emit("turn:end", payload, room=shared_viewer_room(self.session_id))
            )

    def on_event(self, event: Event) -> None:
        if event.type == "user:message":
            self._emit_user_turn(
                event.payload.get("entry_id", ""),
                event.payload.get("display_content", ""),
            )
            return
        if event.type == "chat:start":
            self.chat_started = True
        elif event.type == "chat:end":
            self.chat_ended = True

        self._maybe_emit_agent_board_file_op(event)

        if event.type in _FORWARDED_CONTROL_EVENTS:
            payload = (
                {**event.payload, "session_id": event.session_id}
                if event.session_id
                else dict(event.payload)
            )
            asyncio.create_task(self.sio.emit(event.type, payload, room=self.session_id))
            if event.type in _VIEWER_CONTROL_EVENTS and self._is_session_shared(self.session_id):
                asyncio.create_task(
                    self.sio.emit(
                        event.type,
                        payload,
                        room=shared_viewer_room(self.session_id),
                    )
                )
            if event.type in _STATUS_ROOM_EVENTS:
                asyncio.create_task(
                    self.sio.emit(
                        event.type,
                        payload,
                        room=status_room(self.session_id),
                    )
                )

        projection = self._projection_builder.on_event(event)
        if projection is not None:
            self._emit_projection_result(
                projection,
                event,
                room=self.session_id,
                as_patch=event.type in _COMPACTION_EVENTS,
            )

        if event.type in _VIEWER_PROJECTION_EVENTS:
            viewer_projection = self._viewer_projection_builder.on_event(event)
            if viewer_projection is not None and self._is_session_shared(self.session_id):
                self._emit_projection_result(
                    viewer_projection,
                    event,
                    room=shared_viewer_room(self.session_id),
                    as_patch=event.type in _COMPACTION_EVENTS,
                )

        if self._projection_builder.has_pending_deltas():
            self._schedule_stream_flush()

    def _schedule_stream_flush(self) -> None:
        if self._stream_flush_handle is not None:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._stream_flush_handle = loop.call_later(
            STREAM_DELTA_FLUSH_INTERVAL, self._flush_stream_patches
        )

    def _flush_stream_patches(self) -> None:
        self._stream_flush_handle = None
        for patch in self._projection_builder.flush_pending_deltas():
            self._emit_patch_payload(patch, room=self.session_id)
        if self._viewer_projection_builder.has_pending_deltas() and self._is_session_shared(
            self.session_id
        ):
            for patch in self._viewer_projection_builder.flush_pending_deltas():
                self._emit_patch_payload(patch, room=shared_viewer_room(self.session_id))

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
        try:
            from blade_agent.server.routes.agent_board import agent_board_project_room

            project = self._get_agent_board_project(event.session_id or self.session_id)
            if project is None:
                return
            if event.type == "llm:tool_call:created":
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
        payload["content_delta"] = True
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
        if now - self._agent_board_partial_emit_at.get(key, 0.0) < STREAM_DELTA_FLUSH_INTERVAL:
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

    def _clear_partial_argument_accumulators(self, event: Event) -> None:
        tool_calls = event.payload.get("tool_calls")
        if not isinstance(tool_calls, list):
            return
        session_id = event.session_id or self.session_id
        for index in range(len(tool_calls)):
            key = f"{session_id}:{index}"
            self._agent_board_tool_call_arguments.pop(key, None)
            self._agent_board_partial_emit_at.pop(key, None)

    def _emit_projection_result(
        self,
        projection: PatchEnvelope | TurnProjection | list[PatchEnvelope | TurnProjection],
        event: Event,
        *,
        room: str,
        as_patch: bool = False,
    ) -> None:
        projections = projection if isinstance(projection, list) else [projection]
        for item in projections:
            self._emit_projection(item, event, room=room, as_patch=as_patch)

    def _emit_projection(
        self,
        projection: PatchEnvelope | TurnProjection,
        event: Event,
        *,
        room: str,
        as_patch: bool = False,
    ) -> None:
        if isinstance(projection, PatchEnvelope):
            self._emit_patch_payload(
                projection, room=room, session_id=event.session_id or self.session_id
            )
            return

        payload = projection.model_dump(mode="json")
        payload["session_id"] = event.session_id or self.session_id
        payload["solution_id"] = self._solution_id
        payload["template_id"] = self._template_id
        if as_patch:
            asyncio.create_task(
                self.sio.emit(
                    "turn:patch",
                    {
                        "sequence": projection.sequence,
                        "turn_id": projection.turn_id,
                        "loop_id": projection.loop_id,
                        "patch_type": "sync",
                        "data": {"turn": payload},
                        "session_id": payload["session_id"],
                    },
                    room=room,
                )
            )
            return
        channel = "turn:start" if projection.status == "streaming" else "turn:end"
        asyncio.create_task(self.sio.emit(channel, payload, room=room))

    def _emit_patch_payload(
        self,
        patch: PatchEnvelope,
        *,
        room: str,
        session_id: str | None = None,
    ) -> None:
        # 手工组 payload：patch.data 里的 turn 已经是 JSON 化的 dict，
        # 再走一遍 model_dump(mode="json") 会重复遍历整个 turn 结构。
        payload = {
            "sequence": patch.sequence,
            "turn_id": patch.turn_id,
            "loop_id": patch.loop_id,
            "patch_type": patch.patch_type,
            "data": patch.data,
            "session_id": session_id or self.session_id,
        }
        asyncio.create_task(self.sio.emit("turn:patch", payload, room=room))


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
        project_root = _resolve_dir_path(str(project.dir_path), user_home).resolve()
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
