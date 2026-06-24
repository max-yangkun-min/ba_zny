"""LlmRequestHook that injects a one-time reminder when sandbox ports change."""

from __future__ import annotations

import json
import logging
import sqlite3
import time
from pathlib import Path
from typing import Any

from blade_agent.core.hooks import LlmRequestHookInput, LlmRequestHookOutput

logger = logging.getLogger(__name__)

_NOTIFICATION_TABLE_DDL = """
CREATE TABLE IF NOT EXISTS sandbox_port_change_notifications (
    session_id TEXT NOT NULL,
    old_ports TEXT NOT NULL,
    new_ports TEXT NOT NULL,
    created_at REAL NOT NULL,
    consumed_at REAL,
    PRIMARY KEY (session_id, created_at)
)
"""


def ensure_notification_schema(db_path: Path) -> None:
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(_NOTIFICATION_TABLE_DDL)
        conn.commit()
    finally:
        conn.close()


def record_port_change(
    db_path: Path,
    session_id: str,
    old_ports: list[int],
    new_ports: list[int],
) -> None:
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            INSERT INTO sandbox_port_change_notifications
                (session_id, old_ports, new_ports, created_at)
            VALUES (?, ?, ?, ?)
            """,
            (session_id, json.dumps(old_ports), json.dumps(new_ports), time.time()),
        )
        conn.commit()
    finally:
        conn.close()


class PortChangeNotificationHook:
    """消费端口变化通知，注入一次性 system reminder。"""

    def __init__(self, session_id: str, db_path: Path) -> None:
        self._session_id = session_id
        self._db_path = db_path

    async def prepare_llm_request(
        self, request: LlmRequestHookInput
    ) -> LlmRequestHookOutput | None:
        notification = self._consume_notification()
        if notification is None:
            return None
        old_ports = notification["old_ports"]
        new_ports = notification["new_ports"]
        reminder: dict[str, Any] = {
            "role": "system",
            "content": (
                f"[端口变更通知] 你的沙盒端口已变更：旧端口 {old_ports} → 新端口 {new_ports}。"
                f"请使用新端口号启动服务。"
            ),
        }
        messages = list(request.messages) + [reminder]
        return LlmRequestHookOutput(messages=messages, changed=True)

    def _consume_notification(self) -> dict[str, Any] | None:
        if not self._db_path.exists():
            return None
        try:
            conn = sqlite3.connect(str(self._db_path))
            try:
                row = conn.execute(
                    """
                    SELECT old_ports, new_ports, rowid
                    FROM sandbox_port_change_notifications
                    WHERE session_id = ? AND consumed_at IS NULL
                    ORDER BY created_at ASC
                    LIMIT 1
                    """,
                    (self._session_id,),
                ).fetchone()
                if row is None:
                    return None
                conn.execute(
                    "UPDATE sandbox_port_change_notifications SET consumed_at = ? WHERE rowid = ?",
                    (time.time(), row[2]),
                )
                conn.commit()
                return {
                    "old_ports": json.loads(row[0]),
                    "new_ports": json.loads(row[1]),
                }
            finally:
                conn.close()
        except (sqlite3.OperationalError, sqlite3.DatabaseError):
            logger.debug("port change notification read failed", exc_info=True)
            return None
