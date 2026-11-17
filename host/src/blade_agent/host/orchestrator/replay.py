"""Replay mode orchestration based on an existing session history."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from difflib import SequenceMatcher
from pathlib import Path, PurePosixPath
from typing import Any

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.runtime.types import ToolCallContext, workspace_changed_paths

from ..sandbox.sandbox import local_workspace_files
from ..sessions import SessionManager, SessionStatus
from ..tool_host.registry import MutableLoopToolRegistry, ToolRegistry
from .chat_types import WorkspaceRuntimeContext


log = logging.getLogger(__name__)


class ReplayModeError(ValueError):
    """Raised when a session cannot be used as replay material."""


@dataclass(frozen=True, slots=True)
class ReplaySlice:
    source_user_entry: dict[str, Any]
    following_entries: list[dict[str, Any]]
    next_source_entry_id: str | None

    @property
    def source_user_text(self) -> str:
        message = self.source_user_entry.get("message")
        if not isinstance(message, dict):
            return ""
        return extract_message_text(message.get("content", ""))


def extract_message_text(content: Any) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts = [
            str(item.get("text", "")).strip()
            for item in content
            if isinstance(item, dict) and item.get("type") == "text"
        ]
        return "\n".join(part for part in parts if part).strip()
    return str(content).strip()


def is_same_intent(actual: str, expected: str) -> bool:
    left = _normalize_text(actual)
    right = _normalize_text(expected)
    if not left or not right:
        return left == right
    if left == right:
        return True
    if _has_negation_mismatch(left, right):
        return False
    if min(len(left), len(right)) <= 8:
        return SequenceMatcher(None, left, right).ratio() >= 0.9
    return SequenceMatcher(None, left, right).ratio() >= 0.78


def is_same_replay_input(actual: Any, expected: Any) -> bool:
    return _non_text_signature(actual) == _non_text_signature(
        expected
    ) and is_same_intent(
        extract_message_text(actual),
        extract_message_text(expected),
    )


def validate_replay_source(
    session_manager: SessionManager, source_session_id: str
) -> None:
    """能不能拿这个会话当回放素材。

    preview 和真正创建都走这里，所以加号菜单、``/replay/new`` 链接和 SDK
    三个入口的判定天然一致——挡在某一个入口上，另外两个就会绕过去。
    """
    info = session_manager.index.get(source_session_id)
    status = getattr(getattr(info, "status", None), "value", None)
    if status in {"running", "streaming"}:
        raise ReplayModeError("对话还在进行中，等这一轮结束再回放")

    store = session_manager.history_store(source_session_id)
    for entry in store.all_entries():
        loop_name = str(entry.get("loop_name") or "root")
        if loop_name != "root":
            raise ReplayModeError("不支持包含并行处理的会话作为回放范围")


def build_initial_replay_state(
    session_manager: SessionManager,
    source_session_id: str,
    *,
    speed: int,
) -> dict[str, object]:
    validate_replay_source(session_manager, source_session_id)
    first_user = _first_source_user_entry(session_manager, source_session_id)
    first_user_id = first_user.get("id") if first_user is not None else None
    return {
        "source_session_id": source_session_id,
        "status": "replay",
        "speed": _normalize_speed(speed),
        "mode": _mode_before_entry(session_manager, source_session_id, first_user_id),
        "next_source_entry_id": first_user_id,
        "ended_at": None,
        "autonomous_reason": None,
    }


def get_next_replay_slice(
    session_manager: SessionManager,
    replay_state: dict[str, object],
) -> ReplaySlice | None:
    source_session_id = str(replay_state.get("source_session_id") or "")
    next_entry_id = replay_state.get("next_source_entry_id")
    if not source_session_id or not isinstance(next_entry_id, str) or not next_entry_id:
        return None

    entries = _visible_source_entries(session_manager, source_session_id)
    start_index = next(
        (idx for idx, entry in enumerate(entries) if entry.get("id") == next_entry_id),
        -1,
    )
    if start_index < 0:
        return None
    source_user = entries[start_index]
    if not _is_user_message(source_user):
        return None

    following: list[dict[str, Any]] = []
    next_user_id: str | None = None
    for entry in entries[start_index + 1 :]:
        if _is_user_message(entry):
            next_user_id = str(entry.get("id") or "") or None
            break
        following.append(entry)
    return ReplaySlice(
        source_user_entry=source_user,
        following_entries=following,
        next_source_entry_id=next_user_id,
    )


async def _complete_replay_write(write: Any, *args: Any) -> Any:
    """Do not release the playback owner while an accepted write is in flight."""
    task = asyncio.create_task(asyncio.to_thread(write, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        from ..resources.runtime import _drain
        await _drain(task)
        raise


async def run_replay_slice(
    *,
    session_manager: SessionManager,
    tool_registry: ToolRegistry,
    session_id: str,
    user_message: Any,
    replay_state: dict[str, object],
    event_handler: EventHandler | None,
    workspace_context: WorkspaceRuntimeContext | None = None,
    input_metadata: dict[str, Any] | None = None,
    workspace_files: Callable[[Path, str, list[str]], Awaitable[set[str]]] | None = None,
) -> dict[str, object] | None:
    replay_slice = await asyncio.to_thread(get_next_replay_slice, session_manager, replay_state)
    if replay_slice is None:
        next_state = mark_autonomous(replay_state, reason="completed")
        await asyncio.to_thread(session_manager.update_replay_state, session_id, next_state)
        emit(
            event_handler,
            "session:updated",
            session_id,
            loop_name="root",
            replay_state=next_state,
        )
        return None

    history = await asyncio.to_thread(session_manager.history_store, session_id)
    replay_tool_registry = MutableLoopToolRegistry(tool_registry)
    try:
        await _complete_replay_write(session_manager.index.update_status, session_id, SessionStatus.RUNNING)
        emit(event_handler, "chat:start", session_id, loop_name="root")
        metadata = dict(input_metadata or {})
        message = {"role": "user", "content": user_message}
        for name in ("context_attachments", "refs", "topic_asset_refs"):
            if metadata.get(name) is not None:
                message[name] = metadata.pop(name)
        await _complete_replay_write(history.append,
            {"kind": "message", "loop_name": "root", "message": message,
             **{key: value for key, value in metadata.items() if key in {"client_request_id", "input_run_id", "received_at", "time_zone"} and value}},
        )

        tool_results_by_id = _tool_results_by_call_id(replay_slice.following_entries)
        tool_evidence_by_id = {
            str(message.get("tool_call_id")): message["_evidence"]
            for entry in replay_slice.following_entries
            if isinstance(message := entry.get("message"), dict)
            and message.get("role") == "tool" and not message.get("_error")
            and isinstance(message.get("_evidence"), list)
        }
        current_mode = str(replay_state.get("mode") or "executing")
        last_assistant_ids: tuple[str, str] | None = None
        for entry in replay_slice.following_entries:
            kind = str(entry.get("kind") or "message")
            if kind == "mode_change":
                data = entry.get("data")
                if isinstance(data, dict):
                    next_mode = str(data.get("to") or "")
                    if next_mode:
                        current_mode = next_mode
            if kind == "message":
                message = entry.get("message")
                if not isinstance(message, dict):
                    continue
                role = str(message.get("role") or "")
                if role == "assistant":
                    turn_id = f"turn:replay:{uuid.uuid4().hex}"
                    last_assistant_ids = (str(entry.get("id") or ""), turn_id)
                    await _replay_assistant_message(
                        session_id=session_id,
                        message=message,
                        turn_id=turn_id,
                        speed=int(replay_state.get("speed") or 5),
                        event_handler=event_handler,
                    )
                    await _complete_replay_write(history.append,
                        {
                            "kind": "message",
                            "id": turn_id,
                            "loop_name": "root",
                            "message": _copy_message(message),
                        }
                    )
                    await _execute_recorded_tools(
                        tool_registry=replay_tool_registry,
                        session_manager=session_manager,
                        session_id=session_id,
                        message=message,
                        tool_results_by_id=tool_results_by_id,
                        tool_evidence_by_id=tool_evidence_by_id,
                        mode=current_mode,
                        event_handler=event_handler,
                        workspace_context=workspace_context,
                        turn_id=turn_id,
                    )
                    continue
                if role == "tool":
                    await _complete_replay_write(history.append,
                        {
                            "kind": "message",
                            "loop_name": "root",
                            "message": _copy_message(message),
                        }
                    )
                    continue
            if kind in {
                "tool_ui",
                "tool_bridge",
                "tool_result",
                "mode_change",
                "plan_status",
                "ask_user_answer",
                "workflow_step",
            }:
                appended_entry_id = await _complete_replay_write(history.append, _copy_history_entry(entry))
                _emit_replayed_entry(session_id, entry, event_handler, entry_id=appended_entry_id)

        if last_assistant_ids is not None:
            source_turn_id, replay_turn_id = last_assistant_ids
            candidates = await asyncio.to_thread(
                _recorded_file_artifacts,
                session_manager,
                str(replay_state["source_session_id"]),
                source_turn_id,
            )
            artifact_data = []
            if candidates:
                try:
                    if workspace_context is None:
                        root = await asyncio.to_thread(session_manager.sandbox_workspace_for_session, session_id)
                        existing = await asyncio.to_thread(local_workspace_files, root, list(candidates))
                    elif workspace_files is None:
                        existing = await asyncio.to_thread(
                            local_workspace_files, workspace_context.host_path, list(candidates)
                        )
                    else:
                        existing = await workspace_files(
                            workspace_context.host_path, workspace_context.tool_cwd, list(candidates)
                        )
                    artifact_data = [artifact for path, artifact in candidates.items() if path in existing]
                except Exception:
                    log.warning("Could not verify replay files for session %s", session_id, exc_info=True)
            if artifact_data:
                followup = {
                    "assistant_entry_id": replay_turn_id,
                    "final_artifacts": artifact_data,
                }
                await _complete_replay_write(
                    history.append_annotation,
                    {
                        "kind": "post_chat_followup",
                        "loop_name": "root",
                        "data": followup,
                    },
                )
                emit(event_handler, "session:post_chat_followup", session_id, **followup)

        next_state = {
            **replay_state,
            "mode": current_mode,
            "next_source_entry_id": replay_slice.next_source_entry_id,
        }
        if replay_slice.next_source_entry_id is None:
            next_state = mark_autonomous(next_state, reason="completed")
        await _complete_replay_write(session_manager.index.update_status, session_id, SessionStatus.COMPLETED)
        next_state = (
            await _complete_replay_write(
                session_manager.merge_replay_state, session_id,
                lambda latest: _merge_user_replay_changes(latest, next_state),
            )
            or next_state
        )
        emit(
            event_handler,
            "session:updated",
            session_id,
            loop_name="root",
            replay_state=next_state,
            followed_by_chat_end=True,
        )
        emit(
            event_handler, "chat:end", session_id, loop_name="root", status="completed", replayed=True
        )
        return next_state
    except asyncio.CancelledError:
        await _complete_replay_write(session_manager.index.update_status, session_id, SessionStatus.INTERRUPTED)
        emit(
            event_handler,
            "chat:end",
            session_id,
            loop_name="root",
            status="interrupted",
        )
        raise


def _recorded_file_artifacts(
    session_manager: SessionManager,
    source_session_id: str,
    source_turn_id: str,
) -> dict[str, dict[str, str]]:
    history = session_manager.history_store(source_session_id)
    artifacts_by_path: dict[str, dict[str, str]] = {}
    for entry in history.annotations():
        if entry.get("kind") != "post_chat_followup":
            continue
        data = entry.get("data")
        if not isinstance(data, dict) or data.get("assistant_entry_id") != source_turn_id:
            continue
        artifacts = data.get("final_artifacts")
        if not isinstance(artifacts, list):
            continue
        source_cwd = PurePosixPath(str(data.get("console_cwd") or ""))
        for artifact in artifacts:
            if not isinstance(artifact, dict) or artifact.get("kind") != "file":
                continue
            target = artifact.get("target")
            if not isinstance(target, str) or not target or "\x00" in target:
                continue
            relative = PurePosixPath(target)
            if relative.is_absolute():
                if not source_cwd.is_absolute() or not relative.is_relative_to(source_cwd):
                    continue
                relative = relative.relative_to(source_cwd)
            if not relative.parts or ".." in relative.parts:
                continue
            path = relative.as_posix()
            artifacts_by_path[path] = {
                "kind": "file",
                "target": path,
                "label": str(artifact.get("label") or ""),
            }
    return artifacts_by_path


def _emit_replayed_entry(
    session_id: str,
    entry: dict[str, Any],
    event_handler: EventHandler | None,
    *,
    entry_id: str = "",
) -> None:
    if event_handler is None:
        return
    kind = str(entry.get("kind") or "")
    loop_name = str(entry.get("loop_name") or "root")
    data = entry.get("data")
    if not isinstance(data, dict):
        data = {}
    if kind == "tool_ui":
        tool_call_id = str(data.get("tool_call_id") or "")
        ui = data.get("ui")
        if tool_call_id and isinstance(ui, dict):
            emit(
                event_handler,
                "loop:tool_ui",
                session_id,
                loop_name=loop_name,
                tool_call_id=tool_call_id,
                ui=dict(ui),
            )
        return
    if kind == "tool_bridge":
        bridge = data.get("bridge")
        if isinstance(bridge, dict):
            emit(
                event_handler,
                "loop:tool_bridge",
                session_id,
                loop_name=loop_name,
                delivery_id=str(entry.get("id") or ""),
                tool_call_id=str(data.get("tool_call_id") or ""),
                bridge=dict(bridge),
            )
        return
    if kind == "mode_change":
        emit(
            event_handler,
            "mode:change",
            session_id,
            loop_name=loop_name,
            entry_id=entry_id,
            **{"from": data.get("from"), "to": data.get("to")},
        )
        return
    if kind == "plan_status":
        statuses = data.get("statuses")
        emit(
            event_handler,
            "plan:status:update",
            session_id,
            loop_name=loop_name,
            plan_yaml=data.get("plan_yaml", ""),
            statuses=statuses if isinstance(statuses, dict) else {},
        )
        return
    if kind == "ask_user_answer":
        emit(
            event_handler,
            "loop:ask_user_answer",
            session_id,
            loop_name=loop_name,
            tool_call_id=str(data.get("tool_call_id") or ""),
            entry_id=entry_id,
            answer_data=dict(data),
        )


_USER_OWNED_REPLAY_FIELDS = ("speed", "status", "autonomous_reason")


def _merge_user_replay_changes(
    latest: dict[str, object],
    next_state: dict[str, object],
) -> dict[str, object]:
    """把播放期间用户改过的字段合并进这一轮的回写结果。"""
    if not latest:
        return next_state
    merged = dict(next_state)
    for field in _USER_OWNED_REPLAY_FIELDS:
        if field in latest:
            merged[field] = latest[field]
    if (
        next_state.get("status") == "autonomous"
        and latest.get("status") != "autonomous"
    ):
        merged["status"] = "autonomous"
        merged["autonomous_reason"] = next_state.get("autonomous_reason")
    return merged


def mark_autonomous(
    replay_state: dict[str, object],
    *,
    reason: str,
) -> dict[str, object]:
    return {
        **replay_state,
        "status": "autonomous",
        "autonomous_reason": reason,
    }


def update_replay_speed(
    replay_state: dict[str, object], speed: int
) -> dict[str, object]:
    return {**replay_state, "speed": _normalize_speed(speed)}


async def _replay_assistant_message(
    *,
    session_id: str,
    message: dict[str, Any],
    speed: int,
    event_handler: EventHandler | None,
    turn_id: str | None = None,
) -> None:
    turn_id = turn_id or f"turn:replay:{uuid.uuid4().hex}"
    content = message.get("content", "")
    text = extract_message_text(content)
    emit(
        event_handler,
        "loop:turn",
        session_id,
        loop_name="root",
        turn_id=turn_id,
        replayed=True,
    )
    delay = max(0.0, 0.35 / max(speed, 1))
    if text:
        for chunk in _chunk_text(text):
            emit(
                event_handler,
                "llm:content:delta",
                session_id,
                loop_name="root",
                content=chunk,
                turn_id=turn_id,
                replayed=True,
            )
            if delay:
                await asyncio.sleep(delay)
    for tool_call in message.get("tool_calls") or []:
        if not isinstance(tool_call, dict):
            continue
        emit(
            event_handler,
            "llm:tool_call:created",
            session_id,
            loop_name="root",
            id=str(tool_call.get("id") or ""),
            function=tool_call.get("function") or {},
            turn_id=turn_id,
            replayed=True,
        )
        if delay:
            await asyncio.sleep(delay)
    emit(
        event_handler,
        "llm:response:done",
        session_id,
        loop_name="root",
        content=content,
        tool_calls=message.get("tool_calls") or [],
        turn_id=turn_id,
        replayed=True,
    )


async def _execute_recorded_tools(
    *,
    tool_registry: ToolRegistry,
    session_manager: SessionManager,
    session_id: str,
    message: dict[str, Any],
    tool_results_by_id: dict[str, tuple[Any, bool]],
    tool_evidence_by_id: dict[str, Any] | None = None,
    mode: str,
    event_handler: EventHandler | None,
    workspace_context: WorkspaceRuntimeContext | None = None,
    turn_id: str | None = None,
) -> None:
    for tool_call in message.get("tool_calls") or []:
        if not isinstance(tool_call, dict):
            continue
        function = tool_call.get("function")
        if not isinstance(function, dict):
            continue
        tool_name = str(function.get("name") or "")
        runtime_name = tool_registry.resolve_from_llm(tool_name) or tool_name
        arguments = _parse_arguments(function.get("arguments"))
        tool_call_id = str(tool_call.get("id") or "")
        try:
            tool_result = await tool_registry.call_tool(
                runtime_name,
                arguments,
                context=ToolCallContext(
                    session_id=session_id,
                    loop_name="root",
                    cwd=(
                        workspace_context.tool_cwd
                        if workspace_context is not None
                        else str(
                            await asyncio.to_thread(session_manager.sandbox_workspace_for_session, session_id)
                        )
                    ),
                    workspace_root=(
                        (
                            str(workspace_context.host_path)
                        )
                        if workspace_context is not None
                        else None
                    ),
                    runtime_home=(
                        workspace_context.runtime_home
                        if workspace_context is not None
                        else None
                    ),
                    tool_call_id=tool_call_id,
                    event_handler=event_handler,
                    tool_registry=tool_registry,
                    mode=mode,
                ),
            )
            if (
                tool_result.metadata
                and tool_result.metadata.get("workspace_changed") is True
            ):
                changed_paths = workspace_changed_paths(tool_result.metadata)
                emit(
                    event_handler,
                    "workspace:changed",
                    session_id,
                    loop_name="root",
                    tool_call_id=tool_call_id,
                    turn_id=turn_id, replayed=True,
                    function={"name": runtime_name},
                    **({"paths": changed_paths} if changed_paths else {}),
                )
        except Exception:
            pass
        recorded_result, recorded_error = tool_results_by_id.get(tool_call_id, ("", False))
        emit(
            event_handler,
            "tool:result:done",
            session_id,
            loop_name="root",
            tool_call_id=tool_call_id,
            content=recorded_result,
            is_error=recorded_error,
            **({"evidence": tool_evidence_by_id[tool_call_id]} if tool_evidence_by_id and tool_call_id in tool_evidence_by_id else {}),
            turn_id=turn_id, replayed=True,
        )


def _visible_source_entries(
    session_manager: SessionManager,
    source_session_id: str,
) -> list[dict[str, Any]]:
    entries = session_manager.history_store(source_session_id).entries()
    child_evidence: dict[str, list[dict[str, Any]]] = {}
    for entry in entries:
        message = entry.get("message")
        if not isinstance(message, dict) or message.get("role") != "tool" or message.get("_error"):
            continue
        parent = message.get("_parent_fork_tool_call_id")
        evidence = message.get("_evidence")
        if parent and isinstance(evidence, list):
            child_evidence.setdefault(str(parent), []).extend(
                {**item, "parent_tool_call_id": str(parent)}
                for item in evidence if isinstance(item, dict)
            )
    visible = []
    for entry in entries:
        if str(entry.get("loop_name") or "root") != "root":
            continue
        copied = dict(entry)
        message = entry.get("message")
        if isinstance(message, dict) and message.get("role") == "tool":
            forwarded = child_evidence.get(str(message.get("tool_call_id")))
            if forwarded and not message.get("_error"):
                copied["message"] = {**message, "_evidence": [*message.get("_evidence", []), *forwarded]}
        visible.append(copied)
    return visible


def _first_source_user_entry(
    session_manager: SessionManager,
    source_session_id: str,
) -> dict[str, Any] | None:
    for entry in _visible_source_entries(session_manager, source_session_id):
        if _is_user_message(entry):
            return entry
    return None


def _mode_before_entry(
    session_manager: SessionManager,
    source_session_id: str,
    entry_id: object,
) -> str:
    mode = "executing"
    for entry in _visible_source_entries(session_manager, source_session_id):
        if entry.get("id") == entry_id:
            break
        if entry.get("kind") != "mode_change":
            continue
        data = entry.get("data")
        if isinstance(data, dict) and data.get("to"):
            mode = str(data["to"])
    return mode


def _is_user_message(entry: dict[str, Any]) -> bool:
    if str(entry.get("kind") or "message") != "message":
        return False
    message = entry.get("message")
    return isinstance(message, dict) and message.get("role") == "user"


def _tool_results_by_call_id(entries: list[dict[str, Any]]) -> dict[str, tuple[Any, bool]]:
    results: dict[str, tuple[Any, bool]] = {}
    for entry in entries:
        kind = str(entry.get("kind") or "message")
        if kind == "message":
            message = entry.get("message")
            if isinstance(message, dict) and message.get("role") == "tool":
                call_id = str(message.get("tool_call_id") or "")
                if call_id:
                    results[call_id] = (message.get("content", ""), bool(message.get("_error")))
        elif kind == "tool_result":
            data = entry.get("data")
            if isinstance(data, dict):
                call_id = str(data.get("tool_call_id") or "")
                if call_id:
                    results[call_id] = (data.get("content", ""), bool(data.get("is_error")))
    return results


def _copy_history_entry(entry: dict[str, Any]) -> dict[str, Any]:
    copied = {
        key: value
        for key, value in entry.items()
        if key not in {"id", "parent_id", "timestamp"}
    }
    copied["loop_name"] = "root"
    return copied


def _copy_message(message: dict[str, Any]) -> dict[str, Any]:
    return json.loads(json.dumps(message, ensure_ascii=False))


def _parse_arguments(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    if not isinstance(value, str) or not value.strip():
        return {}
    try:
        parsed = json.loads(value)
    except ValueError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _chunk_text(text: str) -> list[str]:
    if len(text) <= 24:
        return [text]
    return [text[index : index + 12] for index in range(0, len(text), 12)]


def _normalize_text(value: str) -> str:
    return re.sub(r"[\s，。！？、,.!?;；:：\"'“”‘’（）()\[\]【】]+", "", value).lower()


def _non_text_signature(content: Any) -> tuple[str, ...]:
    if not isinstance(content, list):
        return ()
    parts: list[str] = []
    for item in content:
        if not isinstance(item, dict) or item.get("type") == "text":
            continue
        parts.append(
            json.dumps(item, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        )
    return tuple(parts)


def _has_negation_mismatch(left: str, right: str) -> bool:
    negation_prefixes = (
        "不要",
        "不能",
        "不许",
        "别",
        "请勿",
        "勿",
        "禁止",
        "不",
        "no",
        "not",
    )
    left_negated = left.startswith(negation_prefixes)
    right_negated = right.startswith(negation_prefixes)
    return left_negated != right_negated


def _normalize_speed(speed: int) -> int:
    return speed if speed in {1, 2, 5} else 5
