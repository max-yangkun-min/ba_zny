"""Session-to-runtime binding index.

记录每个 session 绑定的运行时类型和 daemon 实例。
"""

from __future__ import annotations

import threading
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.orm import Session

from blade_agent.host import db
from blade_agent.host.db_models import SessionRuntimeRow


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass(frozen=True)
class SessionRuntime:
    session_id: str
    runtime_type: str  # "sandbox" | "daemon"
    daemon_id: str | None
    blade_home: str | None
    bound_at: str


class SessionRuntimeIndex:
    """session_runtime 表的读写封装。"""

    def __init__(self, workspace: Path) -> None:
        self._sessionmaker = db.get_sessionmaker(workspace / ".sessions.db")
        self._lock = threading.Lock()

    def _session(self) -> Session:
        return self._sessionmaker()

    def bind(
        self,
        session_id: str,
        runtime_type: str,
        daemon_id: str | None = None,
        blade_home: str | None = None,
    ) -> SessionRuntime:
        """创建 session 的 runtime 绑定。"""
        now = _now_iso()
        with self._lock, self._session() as s:
            s.execute(
                sa.insert(SessionRuntimeRow).values(
                    session_id=session_id,
                    runtime_type=runtime_type,
                    daemon_id=daemon_id,
                    blade_home=blade_home,
                    bound_at=now,
                )
            )
            s.commit()
        return SessionRuntime(
            session_id=session_id,
            runtime_type=runtime_type,
            daemon_id=daemon_id,
            blade_home=blade_home,
            bound_at=now,
        )

    def get(self, session_id: str) -> SessionRuntime | None:
        """查询 session 的 runtime 绑定。"""
        with self._session() as s:
            row = s.execute(
                sa.select(
                    SessionRuntimeRow.session_id,
                    SessionRuntimeRow.runtime_type,
                    SessionRuntimeRow.daemon_id,
                    SessionRuntimeRow.blade_home,
                    SessionRuntimeRow.bound_at,
                ).where(SessionRuntimeRow.session_id == session_id)
            ).first()
        if row is None:
            return None
        return SessionRuntime(
            session_id=str(row[0]),
            runtime_type=str(row[1]),
            daemon_id=row[2],
            blade_home=row[3],
            bound_at=str(row[4]),
        )

    def delete(self, session_id: str) -> bool:
        """Remove the runtime binding owned by a deleted or rolled-back session."""
        with self._lock, self._session() as s:
            result = s.execute(
                sa.delete(SessionRuntimeRow).where(
                    SessionRuntimeRow.session_id == session_id
                )
            )
            s.commit()
        return db.rowcount(result) > 0
