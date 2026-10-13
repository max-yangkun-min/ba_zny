"""Session capabilities and resource identities, independent of account identity."""

from __future__ import annotations

import hashlib
import re
from pathlib import Path

import sqlalchemy as sa

from .. import db
from ..db_models import AnonymousSessionRow, SessionRow

MAX_ANONYMOUS_SESSIONS = 6


class AnonymousSessionLimitError(ValueError):
    pass


OWNER_PREFIX = "anonymous-"
TOKEN_PREFIX = "ba-anonymous-"
UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")


def anonymous_session_id(user_id: str | None) -> str | None:
    if user_id and user_id.startswith(OWNER_PREFIX):
        value = user_id[len(OWNER_PREFIX):]
        if UUID_RE.fullmatch(value):
            return value
    return None


def session_token(session_id: str) -> str:
    return TOKEN_PREFIX + session_id


def allows_http(method: str, path: str, session_id: str) -> bool:
    """Keep capability access separate from account and session administration."""
    prefix = f"/api/sessions/{session_id}"
    if path == prefix:
        return method == "GET"
    if not path.startswith(prefix + "/"):
        return False
    rest = path[len(prefix) + 1:]
    resource = rest.split("/", 1)[0]
    if method == "GET":
        return rest == "replay/preview" or resource in {
            "messages", "history", "turns", "turn-index", "turn-commands", "media",
            "ls", "files", "download-dir", "checkpoints", "tasks",
            "context-stats", "background-tasks", "solution-files", "feedback",
        }
    if method == "PUT":
        parts = rest.split("/")
        return len(parts) == 3 and parts[0] == "turns" and bool(parts[1]) and parts[2] == "feedback"
    if method == "POST":
        return resource == "upload" or rest == "checkout" or (
            resource == "background-tasks" and rest.endswith("/stop")
        )
    return False


class AnonymousSessionStore:
    def __init__(self, db_path: Path):
        self._sessions = db.get_sessionmaker(db_path)

    def register(self, session_id: str, created_by: str) -> None:
        with self._sessions.begin() as session:
            # Serialize count + registration across workers without extra counters.
            if session.bind.dialect.name == "sqlite":
                session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            else:
                key = int.from_bytes(hashlib.sha256(("anonymous-quota:" + created_by).encode()).digest()[:8], "big", signed=True)
                session.execute(sa.text("SELECT pg_advisory_xact_lock(:key)"), {"key": key})
            count = session.scalar(sa.select(sa.func.count()).select_from(AnonymousSessionRow).where(AnonymousSessionRow.created_by == created_by))
            if count >= MAX_ANONYMOUS_SESSIONS:
                raise AnonymousSessionLimitError("每个账号最多保留 6 个匿名会话，请先删除不再需要的匿名会话")
            session.add(AnonymousSessionRow(session_id=session_id, created_by=created_by))

    def creator(self, session_id: str) -> str | None:
        if not UUID_RE.fullmatch(session_id):
            return None
        with self._sessions() as session:
            return session.execute(sa.select(AnonymousSessionRow.created_by).join(
                SessionRow, SessionRow.id == AnonymousSessionRow.session_id
            ).where(
                AnonymousSessionRow.session_id == session_id,
                SessionRow.user_id == OWNER_PREFIX + session_id,
            )).scalar_one_or_none()


    def list_for_creator(self, created_by: str) -> list[dict[str, str]]:
        with self._sessions() as session:
            rows = session.execute(sa.select(
                SessionRow.id, SessionRow.intent, SessionRow.created_at, SessionRow.status,
            ).join(AnonymousSessionRow, AnonymousSessionRow.session_id == SessionRow.id).where(
                AnonymousSessionRow.created_by == created_by,
            ).order_by(SessionRow.created_at.desc(), SessionRow.id)).all()
            return [dict(row._mapping) for row in rows]
