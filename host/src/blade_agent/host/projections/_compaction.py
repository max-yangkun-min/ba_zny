"""Helpers for compaction turn projections."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from .types import TurnKind, TurnProjection

_OPEN_TAG = "<compaction-summary>"
_CLOSE_TAG = "</compaction-summary>"


def compaction_turn_id(compaction_id: str) -> str:
    return f"compaction:{compaction_id}"


def compaction_summary_preview(content: Any, *, limit: int = 200) -> str | None:
    full = compaction_summary_full(content)
    if not full:
        return None
    lines = [line.strip() for line in full.split("\n") if line.strip()]
    if not lines:
        return None
    return " ".join(lines)[:limit]


def compaction_summary_full(content: Any) -> str | None:
    """返回去掉 <compaction-summary> 标签后的完整摘要文本，保留原始换行结构。"""
    text = str(content or "")
    if not text:
        return None
    text = text.replace(_OPEN_TAG, "", 1).replace(_CLOSE_TAG, "", 1)
    text = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    return text or None


def compaction_failure_reason(data: dict[str, Any]) -> str | None:
    """Normalize the persisted and live compaction failure field aliases."""
    for key in ("failure_reason", "fallback_reason", "reason"):
        value = data.get(key)
        if isinstance(value, str) and value:
            return value
    return None


def build_compaction_turn(
    *,
    sequence: int,
    compaction_id: str,
    loop_id: str,
    status: str,
    timestamp: datetime | None = None,
    content: Any = None,
    archived_files: Any = None,
    archived_tool_calls: Any = None,
    archived_count: Any = None,
    tokens_before: Any = None,
    tokens_after: Any = None,
    saved_ratio: Any = None,
    trigger: Any = None,
    failure_reason: Any = None,
    fallback_applied: Any = None,
    started_at: Any = None,
    duration_ms: Any = None,
) -> TurnProjection:
    before = _as_int(tokens_before)
    after = _as_int(tokens_after)
    if before and before > 0 and after is not None:
        ratio = 1 - (after / before)
    else:
        ratio = _as_float(saved_ratio)
    count = _as_int(archived_count)
    if count is None and isinstance(archived_files, list):
        count = len(archived_files)
    real_started_at = (
        str(started_at) if isinstance(started_at, str) and started_at else None
    )
    real_duration_ms = _as_int(duration_ms)
    return TurnProjection(
        id=compaction_turn_id(compaction_id),
        sequence=sequence,
        turn_id=compaction_turn_id(compaction_id),
        loop_id=loop_id,
        kind=TurnKind.COMPACTION,
        role="system",
        status=status,  # type: ignore[arg-type]
        blocks=[],
        tool_calls=[],
        model=None,
        usage=None,
        # 压缩是独立区间，不是模型请求；没有真实记录时为 None（#2581 A2/I8）。
        duration_ms=real_duration_ms,
        started_at=(
            real_started_at
            if real_started_at is not None
            else (timestamp.isoformat() if timestamp is not None else None)
        ),
        compaction_id=compaction_id,
        summary_preview=compaction_summary_preview(content),
        summary_full=compaction_summary_full(content),
        archived_count=count,
        archived_files=(
            [dict(item) for item in archived_files if isinstance(item, dict)]
            if isinstance(archived_files, list)
            else None
        ),
        archived_tool_calls=(
            [dict(item) for item in archived_tool_calls if isinstance(item, dict)]
            if isinstance(archived_tool_calls, list)
            else None
        ),
        tokens_before=before,
        tokens_after=after,
        saved_ratio=ratio,
        trigger=_as_trigger(trigger),
        failure_reason=str(failure_reason)
        if isinstance(failure_reason, str) and failure_reason
        else None,
        fallback_applied=fallback_applied
        if isinstance(fallback_applied, bool)
        else None,
    )


def _as_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value)
    return None


def _as_float(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    return None


def _as_trigger(value: Any) -> str | None:
    if value in {"auto", "manual", "forced_retry"}:
        return str(value)
    return None
