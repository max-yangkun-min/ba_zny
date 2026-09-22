"""Owner-scoped storage for ordinary chat groups."""
from __future__ import annotations

from datetime import datetime, timezone
from collections.abc import Sequence
from uuid import uuid4
import sqlalchemy as sa
from .. import db
from ..db_models import ChatGroupRow, SessionRow
from ._index_models import ChatGroup
from ..solutions.constants import GENERAL_CHAT_SOLUTION_ID

def _now() -> str:
    return datetime.now(timezone.utc).isoformat()

def _group(row: Sequence[object], count: int = 0) -> ChatGroup:
    group_id, user_id, name, instructions, created_at, updated_at, initiator = row
    return ChatGroup(id=str(group_id), user_id=str(user_id), name=str(name), instructions=str(instructions or ""), created_at=datetime.fromisoformat(str(created_at).replace("Z", "+00:00")), updated_at=datetime.fromisoformat(str(updated_at).replace("Z", "+00:00")), session_count=count, initiator=initiator)

def validate_group_session(group_id: str | None, solution_id: str | None, template_id: str | None) -> None:
    if group_id is not None and (
        solution_id not in (None, "", GENERAL_CHAT_SOLUTION_ID)
        or template_id not in (None, "", "default")
    ):
        raise ValueError("工厂/Solution 会话不能加入聊天分组")


def claim_group(session, group_id: str, user_id: str) -> bool:
    """Serialize membership writes and deletion across workers, including SQLite."""
    result = session.execute(
        sa.update(ChatGroupRow)
        .where(ChatGroupRow.id == group_id, ChatGroupRow.user_id == user_id)
        .values(updated_at=ChatGroupRow.updated_at)
    )
    return bool(db.rowcount(result))


class ChatGroupStore:
    def __init__(self, workspace) -> None:
        self._sessionmaker = db.get_sessionmaker(workspace / ".sessions.db")

    def list(self, user_id: str) -> list[ChatGroup]:
        with self._sessionmaker() as session:
            rows = session.execute(sa.select(ChatGroupRow.id, ChatGroupRow.user_id, ChatGroupRow.name, ChatGroupRow.instructions, ChatGroupRow.created_at, ChatGroupRow.updated_at, ChatGroupRow.initiator, sa.func.count(SessionRow.id)).outerjoin(SessionRow, SessionRow.chat_group_id == ChatGroupRow.id).where(ChatGroupRow.user_id == user_id).group_by(ChatGroupRow.id).order_by(ChatGroupRow.updated_at.desc())).all()
        return [_group(row[:7], int(row[7])) for row in rows]

    def get(self, group_id: str, user_id: str | None = None) -> ChatGroup | None:
        conditions = [ChatGroupRow.id == group_id]
        if user_id is not None:
            conditions.append(ChatGroupRow.user_id == user_id)
        with self._sessionmaker() as session:
            row = session.execute(sa.select(ChatGroupRow.id, ChatGroupRow.user_id, ChatGroupRow.name, ChatGroupRow.instructions, ChatGroupRow.created_at, ChatGroupRow.updated_at, ChatGroupRow.initiator).where(*conditions)).first()
            if row is None:
                return None
            count = session.execute(sa.select(sa.func.count()).select_from(SessionRow).where(SessionRow.chat_group_id == group_id)).scalar_one()
        return _group(row, int(count))

    def create(self, user_id: str, name: str, instructions: str = "", *, initiator: str | None = None) -> ChatGroup:
        group_id, now = str(uuid4()), _now()
        with self._sessionmaker() as session:
            session.execute(sa.insert(ChatGroupRow).values(id=group_id, user_id=user_id, name=name, instructions=instructions, initiator=initiator, created_at=now, updated_at=now))
            session.commit()
        return self.get(group_id, user_id)  # type: ignore[return-value]

    def update(self, group_id: str, user_id: str, *, name: str | None = None, instructions: str | None = None) -> ChatGroup | None:
        values: dict[str, object] = {"updated_at": _now()}
        if name is not None:
            values["name"] = name
        if instructions is not None:
            values["instructions"] = instructions
        with self._sessionmaker() as session:
            result = session.execute(sa.update(ChatGroupRow).where(ChatGroupRow.id == group_id, ChatGroupRow.user_id == user_id).values(**values))
            session.commit()
        return self.get(group_id, user_id) if db.rowcount(result) else None

    def delete(self, group_id: str, user_id: str) -> bool:
        with self._sessionmaker() as session:
            if not claim_group(session, group_id, user_id):
                return False
            if session.execute(sa.select(SessionRow.id).where(
                SessionRow.chat_group_id == group_id
            ).limit(1)).first() is not None:
                raise ValueError("分组中出现了新的对话，请重试删除。")
            result = session.execute(sa.delete(ChatGroupRow).where(ChatGroupRow.id == group_id, ChatGroupRow.user_id == user_id))
            session.commit()
        return bool(db.rowcount(result))
