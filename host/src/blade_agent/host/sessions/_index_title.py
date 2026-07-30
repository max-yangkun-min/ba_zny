"""Atomic session title updates."""

from __future__ import annotations

from typing import TYPE_CHECKING

import sqlalchemy as sa

from .. import db
from ..db_models import SessionRow
from ._index_serialization import now

if TYPE_CHECKING:
    from .index import SessionIndex


def set_if_empty(index: SessionIndex, session_id: str, intent: str) -> bool:
    """Set an automatic title without overwriting a manual rename."""
    with index._lock, index._sessionmaker() as session:
        result = session.execute(
            sa.update(SessionRow)
            .where(
                SessionRow.id == session_id,
                sa.or_(SessionRow.intent.is_(None), sa.func.trim(SessionRow.intent) == ""),
            )
            .values(intent=intent, updated_at=now().isoformat())
        )
        session.commit()
    return db.rowcount(result) > 0
