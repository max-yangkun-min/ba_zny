"""看板任务完成后通知前台会话。"""

from __future__ import annotations

import json
import logging
from typing import Any

from blade_agent.host.agent_board.models import AgentBoardTask

from ..bridge import create_socket_bridge
from ..deps import (
    append_pending_user_message,
    get_agent_board_store,
    get_engine,
    get_socketio_server,
)
from ._agent_board_runtime import task_runtime_summary

logger = logging.getLogger(__name__)


def _extract_submit_summary(task: AgentBoardTask) -> str:
    store = get_agent_board_store()
    events = store.list_task_events(task.project_id, task.id)
    for event in reversed(events):
        if event.kind != "submit_result" or not event.payload_json:
            continue
        try:
            payload = json.loads(event.payload_json)
        except Exception:
            continue
        if isinstance(payload, dict):
            return str(payload.get("summary") or "").strip()
    return ""


def build_task_notification_message(
    task: AgentBoardTask,
    runtime_summary: dict[str, Any],
    session_failed: bool = False,
) -> str:
    summary = _extract_submit_summary(task) or runtime_summary.get(
        "runtime_description", ""
    )
    err_msg = runtime_summary.get("runtime_err_msg", "")
    outputs = runtime_summary.get("outputs", [])
    status_label = "失败" if err_msg or session_failed else "待审核"

    parts = [
        f"看板任务「{task.title}」(#{task.id}) 已完成执行，"
        f"状态已更新为「{status_label}」。",
    ]
    if summary:
        parts.append(f"结果摘要：{summary}")
    for output in outputs if isinstance(outputs, list) else []:
        if not isinstance(output, dict):
            continue
        if output.get("type") == "text" and output.get("content"):
            parts.append(f"文本交付物：{output['content']}")
        elif output.get("type") == "gitea_pr" and output.get("url"):
            parts.append(f"Gitea PR：{output['url']}")
    if err_msg:
        parts.append(f"错误信息：{err_msg}")
    parts.append("请根据结果进行后续处理。")
    body = "\n".join(parts)
    return f"<system-notification>\n{body}\n</system-notification>"


def _find_fallback_conversation_session(
    project_id: int, exclude_session_id: str | None, owner_user_id: str
) -> str | None:
    store = get_agent_board_store()
    engine = get_engine()
    sessions = store.list_sessions(project_id)
    for board_session in reversed(sessions):
        if board_session.session_id == exclude_session_id:
            continue
        if board_session.session_type == "agent_board_task":
            continue
        session = engine.session_manager.index.get(board_session.session_id)
        if session is not None and session.user_id == owner_user_id:
            return board_session.session_id
    return None


async def notify_origin_session(
    task: AgentBoardTask,
    exclude_session_id: str | None,
) -> None:
    store = get_agent_board_store()
    project = store.get(task.project_id)
    if project is None:
        return
    owner_user_id = project.user_id

    engine = get_engine()

    target_sid = task.origin_session_id
    if target_sid and target_sid != exclude_session_id:
        target_session = engine.session_manager.index.get(target_sid)
        if (
            target_session is None
            or target_session.user_id != owner_user_id
            or target_session.is_headless
        ):
            target_sid = None
    else:
        target_sid = None

    if not target_sid:
        target_sid = _find_fallback_conversation_session(
            task.project_id, exclude_session_id, owner_user_id
        )
    if not target_sid:
        return

    session = engine.session_manager.index.get(target_sid)
    if session is None:
        return

    task_session = (
        engine.session_manager.index.get(task.session_id)
        if task.session_id
        else None
    )
    session_failed = (
        task_session is not None
        and task_session.status.value in {"failed", "error"}
    )

    runtime_summary = task_runtime_summary(task)
    message = build_task_notification_message(
        task, runtime_summary, session_failed=session_failed
    )

    if engine._has_running_chat(target_sid):
        append_pending_user_message(target_sid, message)
        return

    sio = get_socketio_server()
    bridge = create_socket_bridge(sio, engine, target_sid)
    try:
        await engine.chat(target_sid, message, event_handler=bridge)
    except RuntimeError as exc:
        if "already running" in str(exc):
            append_pending_user_message(target_sid, message)
        else:
            logger.exception("notify origin session %s failed", target_sid)
    except Exception:
        logger.exception("notify origin session %s failed", target_sid)
