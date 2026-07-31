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


# Sentinel for "argument not provided" so callers can pass an explicit ``None``.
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
