"""GIS -> BA 态势分析：幂等去重、载荷校验、后台 chat 执行。"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from typing import Any

import socketio

from blade_agent.host.sessions import LegacySessionLayoutError, SessionStatus, is_daemon_backed
from blade_agent.server.bridge import SocketBridge, shared_viewer_room, status_room
from blade_agent.server.deps import (
    get_background_sessions,
    get_engine,
    get_session_runtime_index,
)
from blade_agent.server.search_index_runtime import schedule_search_index_rebuild_async

log = logging.getLogger(__name__)

_gis_analysis_seen_message_ids: dict[str, float] = {}
_GIS_ANALYSIS_MESSAGE_TTL_SECONDS = 300.0
_GIS_ANALYSIS_MESSAGE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{8,128}$")
_gis_analysis_session_locks: dict[str, asyncio.Lock] = {}


def gis_analysis_session_lock(session_id: str) -> asyncio.Lock:
    lock = _gis_analysis_session_locks.get(session_id)
    if lock is None:
        lock = asyncio.Lock()
        _gis_analysis_session_locks[session_id] = lock
    return lock


def prune_gis_analysis_seen_message_ids(now: float) -> None:
    ttl = _GIS_ANALYSIS_MESSAGE_TTL_SECONDS
    stale = [mid for mid, ts in _gis_analysis_seen_message_ids.items() if now - ts > ttl]
    for mid in stale:
        _gis_analysis_seen_message_ids.pop(mid, None)


def record_gis_message_id(message_id: str, now: float) -> None:
    _gis_analysis_seen_message_ids[message_id] = now


def is_gis_message_seen(message_id: str) -> bool:
    return message_id in _gis_analysis_seen_message_ids


def gis_analysis_user_message_from_payload(data: dict[str, Any]) -> str:
    """与 multi-agent `chat_handlers._build_gis_input_text` 语义对齐，并附加完整 JSON 供模型引用。"""
    trigger_mode = str(data.get("trigger_mode", "")).strip()
    user_prompt = str(data.get("user_prompt", "")).strip()
    if trigger_mode == "selection_only":
        intro = (
            "这是来自 GIS 的态势分析触发。"
            "请基于当前选中目标进行快速态势分析，给出要点结论与下一步建议。"
        )
    elif trigger_mode == "text_only":
        intro = (
            "这是来自 GIS 的态势分析触发。"
            f"用户诉求：{user_prompt}。"
            "请先基于视口上下文完成首轮分析，必要时再补充查询。"
        )
    else:
        intro = (
            "这是来自 GIS 的态势分析触发。"
            f"用户诉求：{user_prompt}。"
            "请结合选中目标与诉求进行联合分析，并给出结构化结论。"
        )
    json_block = json.dumps(data, ensure_ascii=False)
    return f"{intro}\n\n---GIS分析载荷(JSON)---\n{json_block}"


def validate_gis_analysis_request_payload(data: Any) -> tuple[dict[str, Any] | None, str]:
    """最小校验 GIS 载荷；失败返回 (None, reason_code)。"""
    if not isinstance(data, dict):
        return None, "not_object"
    event_type = data.get("event_type")
    if event_type != "analysis_request":
        return None, "bad_event_type"
    mid = data.get("message_id")
    if not isinstance(mid, str) or not _GIS_ANALYSIS_MESSAGE_ID_RE.fullmatch(mid.strip()):
        return None, "bad_message_id"
    wid = data.get("workspace_id")
    if not isinstance(wid, str) or not wid.strip():
        return None, "bad_workspace_id"
    tm = data.get("trigger_mode")
    if tm not in ("selection_plus_text", "selection_only", "text_only"):
        return None, "bad_trigger_mode"
    if not isinstance(data.get("scope"), dict):
        return None, "bad_scope"
    return data, ""


async def run_gis_analysis_chat_background(
    sio: socketio.AsyncServer,
    sid: str,
    session_id: str,
    user_message: str,
    ensure_scenario_init: Any,
) -> None:
    """GIS 推送的态势分析：不切换规划/执行模式，仅场景初始化（若有）+ engine.chat。"""
    engine = get_engine()
    bg = get_background_sessions()
    session = engine.get_session(session_id)
    if session is None:
        bg.pop(session_id, None)
        return
    runtime_binding = get_session_runtime_index().get(session_id)

    bridge = SocketBridge(
        sio,
        session_id,
        is_session_shared=lambda sid: bool(
            (shared_session := engine.get_session(sid)) and shared_session.shared
        ),
        workspace_watchable_resolver=lambda _session_id: (
            runtime_binding is None or not is_daemon_backed(runtime_binding.runtime_type)
        ),
    )

    async def _emit_workspace_files_changed() -> None:
        payload = {"session_id": session_id}
        await sio.emit("workspace:files_changed", payload, room=session_id)
        if session.shared:
            await sio.emit(
                "workspace:files_changed",
                payload,
                room=shared_viewer_room(session_id),
            )

    pending_title: dict[str, Any] | None = None
    pending_memory: dict[str, Any] | None = None
    try:
        scenario_workspace = engine.get_session_sandbox(session_id)
        try:
            scenario_workspace_changed = await ensure_scenario_init(
                session_id,
                scenario_workspace,
            )
        except Exception as exc:
            log.warning(
                "scenario init script failed for session %s: %s",
                session_id,
                exc,
                exc_info=True,
            )
            notification_payload = {
                "session_id": session_id,
                "notification_type": "scenario:init_script_failed",
                "title": "初始化脚本执行失败，已跳过",
                "detail": str(exc),
                "status": "error",
            }
            await sio.emit("system:notification", notification_payload, room=session_id)
            await sio.emit("system:notification", notification_payload, room=status_room(session_id))
            if session.shared:
                await sio.emit(
                    "system:notification",
                    notification_payload,
                    room=shared_viewer_room(session_id),
                )
        else:
            if scenario_workspace_changed:
                await _emit_workspace_files_changed()

        socket_session = await sio.get_session(sid)
        reg_token = (
            socket_session.get("registry_token")
            if isinstance(socket_session, dict)
            else None
        )
        await engine.chat(
            session_id,
            user_message,
            askuser_answer=None,
            event_handler=bridge,
            registry_token=reg_token,
        )
        pending_title = engine.take_pending_session_title(session_id)
        pending_memory = engine.take_pending_memory_extraction(session_id)
    except asyncio.CancelledError:
        engine.stop(session_id)
        if not bridge.chat_ended:
            engine.session_manager.index.update_status(session_id, SessionStatus.INTERRUPTED)
            chat_end_payload = {"session_id": session_id, "status": "interrupted"}
            await schedule_search_index_rebuild_async(session_id)
            await sio.emit("chat:end", chat_end_payload, room=session_id)
            await sio.emit("chat:end", chat_end_payload, room=status_room(session_id))
            current_session = engine.get_session(session_id)
            if current_session is not None and current_session.shared:
                await sio.emit("chat:end", chat_end_payload, room=shared_viewer_room(session_id))
        raise
    except LegacySessionLayoutError:
        log.warning("legacy session layout rejected for session %s", session_id)
        if bridge.chat_ended:
            return
        await sio.emit(
            "chat:error",
            {
                "message": "session uses a legacy layout and cannot be opened",
                "session_id": session_id,
                "code": "legacy_session_layout",
            },
            room=session_id,
        )
        chat_end_payload = {"session_id": session_id, "status": "failed"}
        await schedule_search_index_rebuild_async(session_id)
        await sio.emit("chat:end", chat_end_payload, room=session_id)
        await sio.emit("chat:end", chat_end_payload, room=status_room(session_id))
        current_session = engine.get_session(session_id)
        if current_session is not None and current_session.shared:
            await sio.emit("chat:end", chat_end_payload, room=shared_viewer_room(session_id))
    except Exception as e:
        log.exception("GIS 态势分析 engine.chat 失败 session=%s", session_id)
        if bridge.chat_ended:
            return
        await sio.emit(
            "system:error",
            {"message": str(e), "session_id": session_id},
            room=session_id,
        )
        chat_end_payload = {"session_id": session_id, "status": "failed"}
        await schedule_search_index_rebuild_async(session_id)
        await sio.emit("chat:end", chat_end_payload, room=session_id)
        await sio.emit("chat:end", chat_end_payload, room=status_room(session_id))
        current_session = engine.get_session(session_id)
        if current_session is not None and current_session.shared:
            await sio.emit("chat:end", chat_end_payload, room=shared_viewer_room(session_id))
    finally:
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
        await engine.release_session_runtime_after_chat(session_id)
        bg.pop(session_id, None)
