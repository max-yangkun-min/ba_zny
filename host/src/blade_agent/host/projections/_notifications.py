"""Helpers for system-notification projection blocks."""

from __future__ import annotations

from typing import Any

from .types import ContentBlock, TurnProjection


def build_system_notification_turn(
    *,
    sequence: int,
    turn_id: str,
    loop_id: str,
    notification_type: str,
    status: str,
    title: str,
    detail: str | None = None,
    metadata: dict[str, Any] | None = None,
) -> TurnProjection:
    return TurnProjection(
        id=turn_id,
        sequence=sequence,
        turn_id=turn_id,
        loop_id=loop_id,
        role="system",
        status="completed",
        blocks=[
            ContentBlock(
                type="system_notification",
                content={
                    "notification_type": notification_type,
                    "status": status,
                    "title": title,
                    "detail": detail,
                    "metadata": metadata or {},
                },
            )
        ],
        tool_calls=[],
        model=None,
        usage=None,
        duration_ms=0,
    )


def build_system_notification_block(
    *,
    notification_type: str,
    status: str,
    title: str,
    detail: str | None = None,
    metadata: dict[str, Any] | None = None,
) -> ContentBlock:
    return ContentBlock(
        type="system_notification",
        content={
            "notification_type": notification_type,
            "status": status,
            "title": title,
            "detail": detail,
            "metadata": metadata or {},
        },
    )


def background_task_status(payload: dict[str, Any]) -> str:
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
