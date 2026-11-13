"""Board task-event access, split out of ``store.py``.

Mixed into ``AgentBoardStore``; relies on the host store providing
``self._lock`` and ``self._sessionmaker``. Self-contained to avoid a circular
import with ``store``. ``TASK_EVENT_COLUMNS`` is reused from
``_task_run_store`` (a leaf module).
"""

from __future__ import annotations

from datetime import datetime, timezone

import sqlalchemy as sa

from .. import db
from ..db_models import AgentBoardTaskEvent as AgentBoardTaskEventRow
from ._task_run_store import TASK_EVENT_COLUMNS as _TASK_EVENT_COLUMNS
from .models import AgentBoardTaskEvent


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


_UNSET = object()


def _row_to_task_event(row) -> AgentBoardTaskEvent:  # noqa: ANN001
    return AgentBoardTaskEvent(
        id=row[0],
        project_id=row[1],
        task_id=row[2],
        session_id=row[3],
        source_id=row[4],
        kind=row[5],
        description=row[6],
        err_msg=row[7],
        actor=row[8],
        payload_json=row[9],
        created_at=row[10],
        run_id=row[11],
    )


class TaskEventStoreMixin:
    """Append/upsert and list board task events."""

    def add_task_event(
        self,
        *,
        project_id: int,
        task_id: int,
        session_id: str,
        source_id: str,
        kind: str,
        description: str,
        err_msg: str = "",
        payload_json: str = "",
        actor: str | None = None,
        created_at: str | None = None,
        run_id: int | None = None,
    ) -> AgentBoardTaskEvent | None:
        timestamp = created_at or _now_iso()
        event_actor = actor or ("user" if kind == "user_comment" else "agent")
        with self._lock, self._sessionmaker() as s:
            stmt = db.dialect_insert(s)(AgentBoardTaskEventRow).values(
                project_id=project_id,
                task_id=task_id,
                session_id=session_id,
                source_id=source_id,
                kind=kind,
                description=description,
                err_msg=err_msg,
                actor=event_actor,
                payload_json=payload_json,
                created_at=timestamp,
                run_id=run_id,
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["task_id", "session_id", "source_id"],
                set_={
                    "kind": stmt.excluded.kind,
                    "description": stmt.excluded.description,
                    "err_msg": stmt.excluded.err_msg,
                    "actor": stmt.excluded.actor,
                    "payload_json": stmt.excluded.payload_json,
                    "created_at": stmt.excluded.created_at,
                    "run_id": stmt.excluded.run_id,
                },
            ).returning(*_TASK_EVENT_COLUMNS)
            row = s.execute(stmt).first()
            s.commit()
        return _row_to_task_event(row) if row else None

    def claim_task_event(
        self,
        *,
        project_id: int,
        task_id: int,
        session_id: str,
        source_id: str,
        kind: str,
        description: str,
        actor: str = "platform",
    ) -> bool:
        """Insert this event unless it already exists; report whether we won.

        The unique key is ``(task_id, session_id, source_id)``, so this is a
        durable "did I already do this" answer — which is what makes a side
        effect that has no natural idempotency of its own (starting a turn in the
        user's session) safe to replay after a crash.
        """
        with self._lock, self._sessionmaker() as s:
            stmt = db.dialect_insert(s)(AgentBoardTaskEventRow).values(
                project_id=project_id,
                task_id=task_id,
                session_id=session_id,
                source_id=source_id,
                kind=kind,
                description=description,
                err_msg="",
                actor=actor,
                payload_json="",
                created_at=_now_iso(),
            )
            stmt = stmt.on_conflict_do_nothing(
                index_elements=["task_id", "session_id", "source_id"],
            ).returning(AgentBoardTaskEventRow.id)
            row = s.execute(stmt).first()
            s.commit()
        return row is not None

    def task_event_exists(
        self, *, task_id: int, session_id: str, source_id: str,
    ) -> bool:
        """Whether this marker was already written.

        Used to distinguish "already done" from "someone is doing it": the
        notification has a started marker and a done marker so a crash between
        them neither loses the notification nor sends it twice.
        """
        with self._lock, self._sessionmaker() as s:
            return s.execute(
                sa.select(AgentBoardTaskEventRow.id).where(
                    AgentBoardTaskEventRow.task_id == task_id,
                    AgentBoardTaskEventRow.session_id == session_id,
                    AgentBoardTaskEventRow.source_id == source_id,
                ).limit(1)
            ).first() is not None

    def drop_task_event(
        self, *, task_id: int, session_id: str, source_id: str,
    ) -> bool:
        """Remove a marker claimed by ``claim_task_event``.

        Needed because the marker has to be written *before* the side effect it
        guards (that is what makes two workers agree), so a side effect that then
        fails must be free to try again.
        """
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(AgentBoardTaskEventRow).where(
                    AgentBoardTaskEventRow.task_id == task_id,
                    AgentBoardTaskEventRow.session_id == session_id,
                    AgentBoardTaskEventRow.source_id == source_id,
                )
            )
            s.commit()
        return db.rowcount(result) > 0

    def list_all_task_events(self, project_id: int) -> list[AgentBoardTaskEvent]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_TASK_EVENT_COLUMNS)
                .where(AgentBoardTaskEventRow.project_id == project_id)
                .order_by(
                    AgentBoardTaskEventRow.created_at.asc(),
                    AgentBoardTaskEventRow.id.asc(),
                )
            ).all()
        return [_row_to_task_event(row) for row in rows]

    def list_task_events(
        self,
        project_id: int,
        task_id: int,
        *,
        run_id: int | None | object = _UNSET,
    ) -> list[AgentBoardTaskEvent]:
        conditions = [
            AgentBoardTaskEventRow.project_id == project_id,
            AgentBoardTaskEventRow.task_id == task_id,
        ]
        if run_id is not _UNSET:
            conditions.append(AgentBoardTaskEventRow.run_id == run_id)
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_TASK_EVENT_COLUMNS)
                .where(*conditions)
                .order_by(
                    AgentBoardTaskEventRow.created_at.asc(),
                    AgentBoardTaskEventRow.id.asc(),
                )
            ).all()
        return [_row_to_task_event(row) for row in rows]
