"""Project membership + pending-member access, split out of ``store.py``.

Mixed into ``AgentBoardStore`` alongside ``TaskRunStoreMixin``; relies on the
host store providing ``self._lock`` and ``self._sessionmaker``. Kept
self-contained (own ``_now_iso`` / column tuple) to avoid importing from
``store`` and creating a circular import.
"""

from __future__ import annotations

from datetime import datetime, timezone

import sqlalchemy as sa

from .. import db
from ..db_models import AgentBoardPendingMember as AgentBoardPendingMemberRow
from ..db_models import AgentBoardProjectMember as AgentBoardProjectMemberRow
from .models import AgentBoardProjectMember


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


_MEMBER_COLUMNS = (
    AgentBoardProjectMemberRow.id,
    AgentBoardProjectMemberRow.project_id,
    AgentBoardProjectMemberRow.user_id,
    AgentBoardProjectMemberRow.role,
    AgentBoardProjectMemberRow.is_favorite,
    AgentBoardProjectMemberRow.added_by,
    AgentBoardProjectMemberRow.added_at,
)


def _row_to_member(row) -> AgentBoardProjectMember:  # noqa: ANN001
    return AgentBoardProjectMember(
        id=row[0],
        project_id=row[1],
        user_id=row[2],
        role=row[3],
        is_favorite=bool(row[4]),
        added_by=row[5],
        added_at=row[6],
    )


class MemberStoreMixin:
    """Membership queries/mutations and session→project pending-member stash."""

    def is_member(self, project_id: int, user_id: str) -> bool:
        with self._sessionmaker() as s:
            return s.execute(
                sa.select(AgentBoardProjectMemberRow.id).where(
                    AgentBoardProjectMemberRow.project_id == project_id,
                    AgentBoardProjectMemberRow.user_id == user_id,
                )
            ).first() is not None

    def is_owner(self, project_id: int, user_id: str) -> bool:
        with self._sessionmaker() as s:
            return s.execute(
                sa.select(AgentBoardProjectMemberRow.id).where(
                    AgentBoardProjectMemberRow.project_id == project_id,
                    AgentBoardProjectMemberRow.user_id == user_id,
                    AgentBoardProjectMemberRow.role == "owner",
                )
            ).first() is not None

    def list_members(self, project_id: int) -> list[AgentBoardProjectMember]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_MEMBER_COLUMNS)
                .where(AgentBoardProjectMemberRow.project_id == project_id)
                .order_by(AgentBoardProjectMemberRow.added_at.asc())
            ).all()
        return [_row_to_member(r) for r in rows]

    def add_member(
        self,
        project_id: int,
        user_id: str,
        *,
        role: str = "member",
        added_by: str | None = None,
    ) -> AgentBoardProjectMember:
        """Add a member; idempotent on (project_id, user_id)."""
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            s.execute(
                db.dialect_insert(s)(AgentBoardProjectMemberRow)
                .values(
                    project_id=project_id,
                    user_id=user_id,
                    role=role,
                    is_favorite=False,
                    added_by=added_by,
                    added_at=now,
                )
                .on_conflict_do_nothing(index_elements=["project_id", "user_id"])
            )
            row = s.execute(
                sa.select(*_MEMBER_COLUMNS).where(
                    AgentBoardProjectMemberRow.project_id == project_id,
                    AgentBoardProjectMemberRow.user_id == user_id,
                )
            ).first()
            s.commit()
        assert row is not None
        return _row_to_member(row)

    def remove_member(self, project_id: int, user_id: str) -> bool:
        """Remove a non-owner member. Owner rows are never removed here."""
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(AgentBoardProjectMemberRow).where(
                    AgentBoardProjectMemberRow.project_id == project_id,
                    AgentBoardProjectMemberRow.user_id == user_id,
                    AgentBoardProjectMemberRow.role != "owner",
                )
            )
            s.commit()
        return db.rowcount(result) > 0

    # ── Pending members (hero-create → lazy project creation) ─────────────────

    def set_pending_members(self, session_id: str, user_ids: list[str]) -> None:
        """Stash invited collaborators for a session before its project exists.

        Replaces any previously stashed set for the session. Applied and
        cleared when the project is created via ``create_project_from_session``.
        """
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.delete(AgentBoardPendingMemberRow).where(
                    AgentBoardPendingMemberRow.session_id == session_id
                )
            )
            for uid in dict.fromkeys(user_ids):
                s.execute(
                    sa.insert(AgentBoardPendingMemberRow).values(
                        session_id=session_id,
                        user_id=uid,
                        created_at=now,
                    )
                )
            s.commit()

    def take_pending_members(self, session_id: str) -> list[str]:
        """Return and delete the stashed collaborators for a session."""
        rows = self.list_pending_members(session_id)
        self.clear_pending_members(session_id)
        return rows

    def list_pending_members(self, session_id: str) -> list[str]:
        """Return stashed collaborators without deleting them."""
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(AgentBoardPendingMemberRow.user_id).where(
                    AgentBoardPendingMemberRow.session_id == session_id
                )
            ).all()
        return [str(r[0]) for r in rows]

    def clear_pending_members(self, session_id: str) -> None:
        """Delete the stashed collaborators for a session."""
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.delete(AgentBoardPendingMemberRow).where(
                    AgentBoardPendingMemberRow.session_id == session_id
                )
            )
            s.commit()
