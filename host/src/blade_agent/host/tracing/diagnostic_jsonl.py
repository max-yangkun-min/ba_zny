"""Local JSONL tracing provider for offline diagnostics."""

from __future__ import annotations

import json
import logging
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

_MAX_TEXT = 2000


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _truncate(value: Any, *, limit: int = _MAX_TEXT) -> Any:
    if isinstance(value, str):
        return value if len(value) <= limit else f"{value[:limit]}...<truncated>"
    if isinstance(value, dict):
        return {str(k): _truncate(v, limit=limit) for k, v in value.items()}
    if isinstance(value, list):
        return [_truncate(item, limit=limit) for item in value[:50]]
    return value


def _message_summary(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    summary: list[dict[str, Any]] = []
    for message in messages[-20:]:
        content = message.get("content")
        if isinstance(content, str):
            content_len = len(content)
        elif isinstance(content, list):
            content_len = sum(len(str(item)) for item in content)
        else:
            content_len = 0
        summary.append(
            {
                "role": message.get("role"),
                "content_len": content_len,
                "has_tool_calls": bool(message.get("tool_calls")),
            }
        )
    return summary


class DiagnosticJsonlTracingProvider:
    """Write low-volume tracing lifecycle records to a local JSONL file."""

    def __init__(self, path: Path) -> None:
        self._path = path.expanduser().resolve()
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()

    def _write(self, event: str, payload: dict[str, Any]) -> None:
        record = {"ts": _now_iso(), "event": event, **payload}
        try:
            line = json.dumps(record, ensure_ascii=False, default=str)
            with self._lock, self._path.open("a", encoding="utf-8") as handle:
                handle.write(line)
                handle.write("\n")
        except Exception:
            logger.warning("Failed to write diagnostic tracing JSONL", exc_info=True)

    def on_chat_start(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        metadata: dict[str, Any],
    ) -> None:
        self._write(
            "chat.start",
            {
                "session_id": session_id,
                "chat_run_id": chat_run_id,
                "loop_name": loop_name,
                "metadata": _truncate(metadata),
            },
        )

    def on_chat_end(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        metadata: dict[str, Any],
    ) -> None:
        self._write(
            "chat.end",
            {
                "session_id": session_id,
                "chat_run_id": chat_run_id,
                "loop_name": loop_name,
                "status": metadata.get("status"),
                "duration_ms": metadata.get("duration_ms"),
                "metadata": _truncate(metadata),
            },
        )

    def on_llm_request(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        model: str,
        llm_request_id: str = "",
    ) -> None:
        self._write(
            "llm.request",
            {
                "session_id": session_id,
                "chat_run_id": chat_run_id,
                "loop_name": loop_name,
                "llm_request_id": llm_request_id,
                "model": model,
                "message_count": len(messages),
                "messages": _message_summary(messages),
                "tool_count": len(tools or []),
            },
        )

    def on_llm_response(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        response: dict[str, Any],
        duration_ms: float,
        llm_request_id: str = "",
    ) -> None:
        self._write(
            "llm.response",
            {
                "session_id": session_id,
                "chat_run_id": chat_run_id,
                "loop_name": loop_name,
                "llm_request_id": llm_request_id,
                "duration_ms": duration_ms,
                "content_len": len(str(response.get("content") or "")),
                "tool_call_count": len(response.get("tool_calls") or []),
                "usage": _truncate(response.get("_usage")),
                "finish_reason": response.get("_finish_reason"),
            },
        )

    def on_llm_error(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        error: Exception,
        duration_ms: float,
        llm_request_id: str = "",
    ) -> None:
        self._write(
            "llm.error",
            {
                "session_id": session_id,
                "chat_run_id": chat_run_id,
                "loop_name": loop_name,
                "llm_request_id": llm_request_id,
                "duration_ms": duration_ms,
                "error": str(error),
            },
        )

    def on_tool_start(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        tool_name: str,
        arguments: dict[str, Any],
        tool_call_id: str = "",
    ) -> None:
        self._write(
            "tool.start",
            {
                "session_id": session_id,
                "chat_run_id": chat_run_id,
                "loop_name": loop_name,
                "tool_call_id": tool_call_id,
                "tool_name": tool_name,
                "argument_keys": sorted(str(key) for key in arguments),
            },
        )

    def on_tool_end(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        tool_name: str,
        result: str,
        is_error: bool,
        duration_ms: float,
        tool_call_id: str = "",
    ) -> None:
        self._write(
            "tool.end",
            {
                "session_id": session_id,
                "chat_run_id": chat_run_id,
                "loop_name": loop_name,
                "tool_call_id": tool_call_id,
                "tool_name": tool_name,
                "is_error": is_error,
                "duration_ms": duration_ms,
                "result_preview": _truncate(result),
            },
        )

    def get_extra_headers(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
    ) -> dict[str, str]:
        del session_id, chat_run_id, loop_name
        return {}

    def flush(self) -> None:
        return None
