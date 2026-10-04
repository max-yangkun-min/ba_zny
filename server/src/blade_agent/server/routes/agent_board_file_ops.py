"""Agent Board file operation history routes."""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from fastapi import APIRouter, Depends, Query

from ..deps import get_agent_board_store, get_current_user_id, get_engine
from .agent_board import _get_project_or_404

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/agent-board", tags=["agent-board"])
FILE_OP_ACTIONS = frozenset({"Write", "Edit", "MultiEdit"})
FILE_OP_CONTENT_PREVIEW_LIMIT = 200_000


def _parse_tool_arguments(value: object) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    if not isinstance(value, str):
        return {}
    try:
        parsed = json.loads(value)
    except Exception:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _file_op_from_tool_call(
    *,
    project_id: int,
    session_id: str,
    entry_id: str,
    timestamp: str,
    index: int,
    tool_call: dict[str, Any],
) -> dict[str, Any] | None:
    function = tool_call.get("function")
    if not isinstance(function, dict):
        return None
    raw_name = str(function.get("name") or "")
    action = raw_name.split(":", 1)[-1]
    if action not in FILE_OP_ACTIONS:
        return None
    args = _parse_tool_arguments(function.get("arguments"))
    file_path = str(args.get("file_path") or args.get("path") or ".").strip()
    return {
        "project_id": project_id,
        "session_id": session_id,
        "tool_call_id": str(tool_call.get("id") or f"{entry_id}:{index}"),
        "action": action,
        "file_path": file_path or ".",
        "description": str(args.get("description") or "").strip(),
        "content_preview": _file_op_content_preview(action, args),
        "created_at": timestamp,
    }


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
            if not isinstance(new_text, str) or not new_text:
                continue
            if isinstance(old_text, str) and old_text:
                chunks.append(
                    f"# edit {index}\n{_format_diff_block('-', old_text)}\n"
                    f"{_format_diff_block('+', new_text)}"
                )
            else:
                chunks.append(f"# edit {index}\n{_format_diff_block('+', new_text)}")
        return _truncate_content_preview("\n".join(chunks))
    return ""


def _format_diff_block(prefix: str, text: str) -> str:
    lines = text.replace("\r\n", "\n").split("\n")
    return "\n".join(f"{prefix} {line}" for line in lines)


def _truncate_content_preview(content: str) -> str:
    normalized = content.replace("\r\n", "\n").strip()
    if len(normalized) <= FILE_OP_CONTENT_PREVIEW_LIMIT:
        return normalized
    return f"{normalized[:FILE_OP_CONTENT_PREVIEW_LIMIT]}…"


def _collect_session_file_ops(project_id: int, session_id: str) -> list[dict[str, Any]]:
    try:
        history = get_engine().session_manager.history_store(session_id)
        history.load()
        entries = history.entries()
    except Exception:
        logger.exception("[agent-board] failed to read file ops: session=%s", session_id)
        return []
    file_ops: list[dict[str, Any]] = []
    for entry in entries:
        entry_id = str(entry.get("id") or "")
        timestamp = str(entry.get("timestamp") or "")
        message = entry.get("message")
        if not isinstance(message, dict):
            continue
        for index, tool_call in enumerate(message.get("tool_calls") or []):
            if not isinstance(tool_call, dict):
                continue
            op = _file_op_from_tool_call(
                project_id=project_id,
                session_id=session_id,
                entry_id=entry_id,
                timestamp=timestamp,
                index=index,
                tool_call=tool_call,
            )
            if op is not None:
                file_ops.append(op)
    return file_ops


@router.get("/projects/{project_id}/file-ops")
async def list_project_file_ops(
    project_id: int,
    limit: int = Query(200, ge=1, le=1000),
    user_id: str = Depends(get_current_user_id),
):
    _get_project_or_404(project_id, user_id)
    store = get_agent_board_store()
    ops: list[dict[str, Any]] = []
    for session in await asyncio.to_thread(store.list_sessions, project_id):
        ops.extend((await asyncio.to_thread(_collect_session_file_ops, project_id, session.session_id)))
    ops.sort(key=lambda item: str(item.get("created_at") or ""), reverse=True)
    return {"items": ops[:limit]}
