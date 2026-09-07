"""Owner-scoped storage for ordinary chat projects."""
from __future__ import annotations

from datetime import datetime, timezone
from uuid import uuid4
import sqlalchemy as sa
from .. import db
from ..db_models import ChatProjectRow, SessionRow
from ._index_models import ChatProject

def _now() -> str:
    return datetime.now(timezone.utc).isoformat()

def _project(row: sa.Row[tuple[object, ...]], count: int = 0) -> ChatProject:
    project_id, user_id, name, instructions, created_at, updated_at = row
    return ChatProject(id=str(project_id), user_id=str(user_id), name=str(name), instructions=str(instructions or ""), created_at=datetime.fromisoformat(str(created_at).replace("Z", "+00:00")), updated_at=datetime.fromisoformat(str(updated_at).replace("Z", "+00:00")), session_count=count)

class ChatProjectStore:
    def __init__(self, workspace) -> None:
        self._sessionmaker = db.get_sessionmaker(workspace / ".sessions.db")

    def list(self, user_id: str) -> list[ChatProject]:
        with self._sessionmaker() as session:
            rows = session.execute(sa.select(ChatProjectRow.id, ChatProjectRow.user_id, ChatProjectRow.name, ChatProjectRow.instructions, ChatProjectRow.created_at, ChatProjectRow.updated_at, sa.func.count(SessionRow.id)).outerjoin(SessionRow, SessionRow.chat_project_id == ChatProjectRow.id).where(ChatProjectRow.user_id == user_id).group_by(ChatProjectRow.id).order_by(ChatProjectRow.updated_at.desc())).all()
        return [_project(row[:6], int(row[6])) for row in rows]

    def get(self, project_id: str, user_id: str | None = None) -> ChatProject | None:
        conditions = [ChatProjectRow.id == project_id]
        if user_id is not None:
            conditions.append(ChatProjectRow.user_id == user_id)
        with self._sessionmaker() as session:
            row = session.execute(sa.select(ChatProjectRow.id, ChatProjectRow.user_id, ChatProjectRow.name, ChatProjectRow.instructions, ChatProjectRow.created_at, ChatProjectRow.updated_at).where(*conditions)).first()
            if row is None:
                return None
            count = session.execute(sa.select(sa.func.count()).select_from(SessionRow).where(SessionRow.chat_project_id == project_id)).scalar_one()
        return _project(row, int(count))

    def create(self, user_id: str, name: str, instructions: str = "") -> ChatProject:
        project_id, now = str(uuid4()), _now()
        with self._sessionmaker() as session:
            session.execute(sa.insert(ChatProjectRow).values(id=project_id, user_id=user_id, name=name, instructions=instructions, created_at=now, updated_at=now))
            session.commit()
        return self.get(project_id, user_id)  # type: ignore[return-value]

    def update(self, project_id: str, user_id: str, *, name: str | None = None, instructions: str | None = None) -> ChatProject | None:
        values: dict[str, object] = {"updated_at": _now()}
        if name is not None:
            values["name"] = name
        if instructions is not None:
            values["instructions"] = instructions
        with self._sessionmaker() as session:
            result = session.execute(sa.update(ChatProjectRow).where(ChatProjectRow.id == project_id, ChatProjectRow.user_id == user_id).values(**values))
            session.commit()
        return self.get(project_id, user_id) if db.rowcount(result) else None

    def delete(self, project_id: str, user_id: str) -> bool:
        with self._sessionmaker() as session:
            result = session.execute(sa.delete(ChatProjectRow).where(ChatProjectRow.id == project_id, ChatProjectRow.user_id == user_id))
            session.commit()
        return bool(db.rowcount(result))
