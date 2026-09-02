"""Session-to-runtime binding index.

记录每个 session 绑定的运行时类型和 daemon 实例。
"""

from __future__ import annotations

import threading
from collections.abc import Collection
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.orm import Session

from blade_agent.host import db
from blade_agent.host.db_models import SessionRuntimeRow


# 两种运行时的会话都住在一台 daemon 机器上：工作目录、文件、Git、命令执行
# 全部通过同一条 daemon 连接走。区别只在谁驱动这一轮对话——"daemon" 是
# BladeAgent 自己的 agent loop，"native" 是 daemon 上的原生智能体 CLI。
# 凡是判断"这个会话的文件/命令在不在本机"的地方都用 is_daemon_backed()，
# 不要再逐处比较 runtime_type 字面量：漏一处就会把 native 会话当成本地沙盒，
# 静默读到空目录或把上传写到错的机器上。
DAEMON_BACKED_RUNTIME_TYPES = frozenset({"daemon", "native"})


def is_daemon_backed(runtime_type: str | None) -> bool:
    """Whether this runtime's workspace lives on a remote daemon."""
    return runtime_type in DAEMON_BACKED_RUNTIME_TYPES


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass(frozen=True)
class SessionRuntime:
    session_id: str
    runtime_type: str  # "sandbox" | "daemon" | "native"
    daemon_id: str | None
    agent_runtime_id: str | None
    provider_thread_id: str | None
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
        agent_runtime_id: str | None = None,
        provider_thread_id: str | None = None,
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
                    agent_runtime_id=agent_runtime_id,
                    provider_thread_id=provider_thread_id,
                    blade_home=blade_home,
                    bound_at=now,
                )
            )
            s.commit()
        return SessionRuntime(
            session_id=session_id,
            runtime_type=runtime_type,
            daemon_id=daemon_id,
            agent_runtime_id=agent_runtime_id,
            provider_thread_id=provider_thread_id,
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
                    SessionRuntimeRow.agent_runtime_id,
                    SessionRuntimeRow.provider_thread_id,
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
            agent_runtime_id=row[3],
            provider_thread_id=row[4],
            blade_home=row[5],
            bound_at=str(row[6]),
        )

    def list_by_session_ids(self, session_ids: Collection[str]) -> list[SessionRuntime]:
        ids = tuple(session_ids)
        if not ids:
            return []
        with self._session() as s:
            rows = s.execute(
                sa.select(
                    SessionRuntimeRow.session_id,
                    SessionRuntimeRow.runtime_type,
                    SessionRuntimeRow.daemon_id,
                    SessionRuntimeRow.agent_runtime_id,
                    SessionRuntimeRow.provider_thread_id,
                    SessionRuntimeRow.blade_home,
                    SessionRuntimeRow.bound_at,
                ).where(SessionRuntimeRow.session_id.in_(ids))
            ).all()
        return [
            SessionRuntime(
                session_id=str(row[0]),
                runtime_type=str(row[1]),
                daemon_id=row[2],
                agent_runtime_id=row[3],
                provider_thread_id=row[4],
                blade_home=row[5],
                bound_at=str(row[6]),
            )
            for row in rows
        ]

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

    def update_provider_thread(self, session_id: str, provider_thread_id: str) -> bool:
        """Store the provider-native session ID once a CLI reports it."""
        value = provider_thread_id.strip()
        if not value:
            return False
        with self._lock, self._session() as s:
            result = s.execute(
                sa.update(SessionRuntimeRow)
                .where(SessionRuntimeRow.session_id == session_id)
                .values(provider_thread_id=value)
            )
            s.commit()
        return db.rowcount(result) > 0
