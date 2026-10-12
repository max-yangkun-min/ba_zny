from __future__ import annotations

import json
from typing import Any

HEADLESS_TASK_OUTPUT_SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {
            "type": "string",
            "description": "任务结果摘要。完成或失败时都应填写。",
        },
        "outputs": {
            "type": "array",
            "description": "任务交付物列表。没有交付物时填写空数组。",
            "items": {
                "type": "object",
                "properties": {
                    "type": {"type": "string", "enum": ["text"]},
                    "content": {
                        "type": "string",
                        "description": "需要交付给用户的文本内容。",
                    },
                },
                "required": ["type", "content"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["summary", "outputs"],
}


def _parse_tool_arguments(value: object) -> dict[str, object]:
    if isinstance(value, dict):
        return value
    if not isinstance(value, str):
        return {}
    try:
        parsed = json.loads(value)
    except Exception:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def extract_task_outputs(payload_json: str) -> list[dict[str, str]]:
    if not payload_json:
        return []
    try:
        payload = json.loads(payload_json)
    except Exception:
        return []
    if not isinstance(payload, dict):
        return []
    outputs = payload.get("outputs")
    if not isinstance(outputs, list):
        return []
    result: list[dict[str, str]] = []
    for output in outputs:
        if not isinstance(output, dict):
            continue
        output_type = output.get("type")
        if output_type == "text":
            content = output.get("content")
            if isinstance(content, str) and content.strip():
                result.append({"type": "text", "content": content.strip()})
    return result


# 每个 (session, task) 已同步过的历史文件签名 (mtime_ns, size)。
# 看板列表 GET 会对每个任务调用 sync，而解析整份 session.jsonl 很贵；
# 文件没变时直接跳过，只有历史真的追加了才重新解析。
_synced_history_signatures: dict[tuple[str, int], tuple[int, int]] = {}


def sync_task_runtime_events(task: Any) -> None:
    from ..deps import get_engine, get_agent_board_store

    if not task.session_id:
        return
    manager = get_engine().session_manager
    session_file = manager.history_dir(task.session_id) / "session.jsonl"
    try:
        stat = session_file.stat()
    except OSError:
        return
    cache_key = (task.session_id, task.id)
    signature = (stat.st_mtime_ns, stat.st_size)
    if _synced_history_signatures.get(cache_key) == signature:
        return
    try:
        history = manager.history_store(task.session_id)
        entries = history.entries()
    except Exception:
        return
    store = get_agent_board_store()
    successful_submit_ids: set[str] = set()
    for entry in entries:
        message = entry.get("message")
        if not isinstance(message, dict) or message.get("role") != "tool":
            continue
        tool_call_id = str(message.get("tool_call_id") or "")
        content = message.get("content")
        if not tool_call_id or not isinstance(content, str):
            continue
        try:
            result = json.loads(content)
        except (TypeError, ValueError):
            continue
        if isinstance(result, dict) and result.get("status") == "submitted":
            successful_submit_ids.add(tool_call_id)
    for entry in entries:
        entry_id = str(entry.get("id") or "")
        timestamp = str(entry.get("timestamp") or "")
        message = entry.get("message")
        if not entry_id or not isinstance(message, dict):
            continue
        for index, tool_call in enumerate(message.get("tool_calls") or []):
            if not isinstance(tool_call, dict):
                continue
            function = tool_call.get("function")
            if not isinstance(function, dict):
                continue
            name = str(function.get("name") or "")
            if name == "submit_result" and str(tool_call.get("id") or "") not in successful_submit_ids:
                continue
            args = _parse_tool_arguments(function.get("arguments"))
            description = str(args.get("description") or "").strip()
            if not description:
                continue
            err_msg = (
                str(args.get("err_msg") or "").strip()
                if name == "submit_result"
                else ""
            )
            store.add_task_event(
                project_id=task.project_id,
                task_id=task.id,
                run_id=task.active_run_id,
                session_id=task.session_id,
                source_id=f"{entry_id}:{index}",
                kind="submit_result" if name == "submit_result" else "tool_description",
                description=description,
                err_msg=err_msg,
                payload_json=json.dumps(args, ensure_ascii=False),
                created_at=timestamp or None,
            )
    _synced_history_signatures[cache_key] = signature


def session_display_fields(session_id: str | None) -> dict[str, str]:
    """看板卡片展示用的会话字段：状态 + 智能体意图。"""
    from ..deps import get_engine

    session_status = ""
    session_intent = ""
    if session_id:
        session = get_engine().session_manager.index.get(session_id)
        if session is not None:
            session_status = session.status.value
            session_intent = (session.intent or "").strip()
            # 创建任务会话时写入的占位意图（见 _dispatch_agent_task），
            # 对卡片展示没有信息量，置空让前端回退到任务标题
            if session_intent.startswith("看板任务 - "):
                session_intent = ""
    return {"session_status": session_status, "session_intent": session_intent}


def task_runtime_summary(task: Any) -> dict[str, Any]:
    from ..deps import get_agent_board_store

    if task.assignee_type != "agent" or task.active_run_id is None:
        return {}
    sync_task_runtime_events(task)
    events = get_agent_board_store().list_task_events(
        task.project_id,
        task.id,
        run_id=task.active_run_id,
    )
    if not events:
        return {}
    submit_event = next(
        (event for event in reversed(events) if event.kind == "submit_result"), None
    )
    latest_event = events[-1]
    event = (
        latest_event
        if latest_event.kind
        in {
            "stopped",
            "interrupted",
            "launch_failed",
            "execution_failed",
            "run_failed",
            "run_succeeded",
        }
        else (submit_event or latest_event)
    )
    if event.kind in {"stopped", "interrupted"}:
        runtime_state = "interrupted"
    elif event.kind in {"run_queued", "rework_requested"}:
        runtime_state = "queued"
    elif event.err_msg or event.kind in {
        "launch_failed",
        "execution_failed",
        "run_failed",
    }:
        runtime_state = "error"
    elif event.kind in {"submit_result", "run_succeeded"}:
        runtime_state = "success"
    else:
        runtime_state = "running"
    summary: dict[str, Any] = {
        "runtime_description": event.description,
        "runtime_state": runtime_state,
        "runtime_err_msg": event.err_msg,
    }
    if submit_event is not None:
        outputs = extract_task_outputs(submit_event.payload_json)
        summary["outputs"] = outputs
    return summary
