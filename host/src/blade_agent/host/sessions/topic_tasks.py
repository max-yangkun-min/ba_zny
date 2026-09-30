"""Shared topic tasks; execution sessions remain private to their creator."""

from __future__ import annotations

from pathlib import Path
from typing import Any
from uuid import uuid4

import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError

from .. import db
from ..db_models import ChatGroupMemberRow, ChatGroupTaskRow, SessionRow
from .chat_groups import TopicAccessError, _now, lock_topic, require_topic_role


def _values(row: ChatGroupTaskRow) -> dict[str, Any]:
    return {
        column.name: getattr(row, column.name)
        for column in ChatGroupTaskRow.__table__.columns
    }


class TopicTaskStore:
    def __init__(self, workspace: Path) -> None:
        self._sessionmaker = db.get_sessionmaker(workspace / ".sessions.db")

    @staticmethod
    def _validate_owner(session, group_id: str, owner_user_id: str) -> None:
        if session.get(ChatGroupMemberRow, (group_id, owner_user_id)) is None:
            raise TopicAccessError(422, "负责人必须是主题现有成员，请重新选择")

    @staticmethod
    def _find(session, group_id: str, task_id: str) -> ChatGroupTaskRow:
        row = session.get(ChatGroupTaskRow, task_id)
        if row is None or row.group_id != group_id:
            raise TopicAccessError(404, "任务不存在")
        return row

    @staticmethod
    def _visible(session, rows, user_id: str) -> list[dict[str, Any]]:
        if not rows:
            return []
        group_id = rows[0].group_id
        members = set(
            session.execute(
                sa.select(ChatGroupMemberRow.user_id).where(
                    ChatGroupMemberRow.group_id == group_id,
                )
            ).scalars()
        )
        ids = {row.session_id for row in rows if row.session_id}
        own_sessions = (
            set(
                session.execute(
                    sa.select(SessionRow.id).where(
                        SessionRow.id.in_(ids),
                        SessionRow.user_id == user_id,
                    )
                ).scalars()
            )
            if ids
            else set()
        )
        result = []
        for row in rows:
            payload = _values(row)
            payload["owner_left"] = row.owner_user_id not in members
            payload["agent_started"] = bool(row.session_id)
            payload["can_open_session"] = row.session_id in own_sessions
            payload["session_id"] = (
                row.session_id if payload["can_open_session"] else None
            )
            result.append(payload)
        return result

    def list(self, group_id: str, user_id: str) -> list[dict[str, Any]]:
        with self._sessionmaker() as session:
            require_topic_role(group_id, user_id, session=session)
            rows = list(
                session.execute(
                    sa.select(ChatGroupTaskRow)
                    .where(
                        ChatGroupTaskRow.group_id == group_id,
                    )
                    .order_by(
                        sa.case(
                            (ChatGroupTaskRow.status == "doing", 0),
                            (ChatGroupTaskRow.status == "todo", 1),
                            else_=2,
                        ),
                        ChatGroupTaskRow.number,
                    )
                ).scalars()
            )
            return self._visible(session, rows, user_id)

    def get(self, group_id: str, task_id: str, user_id: str) -> dict[str, Any]:
        with self._sessionmaker() as session:
            require_topic_role(group_id, user_id, session=session)
            return self._visible(
                session, [self._find(session, group_id, task_id)], user_id
            )[0]

    def create(
        self,
        group_id: str,
        user_id: str,
        *,
        title: str,
        owner_user_id: str,
        description: str = "",
        due_date: str | None = None,
        start_agent: bool = False,
    ) -> dict[str, Any]:
        task_id = str(uuid4())
        for attempt in range(2):
            try:
                with self._sessionmaker() as session:
                    lock_topic(session, group_id)
                    require_topic_role(group_id, user_id, "editor", session=session)
                    self._validate_owner(session, group_id, owner_user_id)
                    number = (
                        session.execute(
                            sa.select(
                                sa.func.coalesce(
                                    sa.func.max(ChatGroupTaskRow.number), 0
                                )
                            ).where(ChatGroupTaskRow.group_id == group_id)
                        ).scalar_one()
                        + 1
                    )
                    now = _now()
                    session.add(
                        ChatGroupTaskRow(
                            id=task_id,
                            group_id=group_id,
                            number=number,
                            title=title,
                            description=description,
                            owner_user_id=owner_user_id,
                            due_date=due_date,
                            status="doing" if start_agent else "todo",
                            created_by=user_id,
                            created_at=now,
                            updated_at=now,
                        )
                    )
                    session.commit()
                break
            except IntegrityError:
                if attempt:
                    raise
        return self.get(group_id, task_id, user_id)

    def update(
        self, group_id: str, task_id: str, user_id: str, **changes: Any
    ) -> dict[str, Any]:
        allowed = {"title", "description", "owner_user_id", "due_date", "status"}
        if not changes or not set(changes) <= allowed:
            raise TopicAccessError(422, "请提供可修改的任务字段")
        with self._sessionmaker() as session:
            lock_topic(session, group_id)
            require_topic_role(group_id, user_id, "editor", session=session)
            row = self._find(session, group_id, task_id)
            self._validate_owner(
                session, group_id, changes.get("owner_user_id", row.owner_user_id)
            )
            session.execute(
                sa.update(ChatGroupTaskRow)
                .where(
                    ChatGroupTaskRow.id == task_id,
                )
                .values(**changes, updated_at=_now())
            )
            session.commit()
        return self.get(group_id, task_id, user_id)

    def delete(self, group_id: str, task_id: str, user_id: str) -> None:
        with self._sessionmaker() as session:
            lock_topic(session, group_id)
            require_topic_role(group_id, user_id, "editor", session=session)
            session.delete(self._find(session, group_id, task_id))
            session.commit()

    def set_started_session(
        self, group_id: str, task_id: str, user_id: str, session_id: str
    ) -> None:
        with self._sessionmaker() as session:
            lock_topic(session, group_id)
            require_topic_role(group_id, user_id, "editor", session=session)
            self._find(session, group_id, task_id)
            conversation = session.get(SessionRow, session_id)
            if (
                conversation is None
                or str(conversation.user_id) != user_id
                or str(conversation.chat_group_id) != group_id
            ):
                raise TopicAccessError(409, "助手会话已不属于此主题")
            session.execute(
                sa.update(ChatGroupTaskRow)
                .where(
                    ChatGroupTaskRow.id == task_id,
                )
                .values(session_id=session_id, updated_at=_now())
            )
            session.commit()

    def reset_failed_start(self, group_id: str, task_id: str) -> None:
        # Internal rollback only, even if the initiating member was just removed.
        # Never retry execution or infer task completion from an agent result.
        with self._sessionmaker() as session:
            lock_topic(session, group_id)
            session.execute(
                sa.update(ChatGroupTaskRow)
                .where(
                    ChatGroupTaskRow.id == task_id,
                    ChatGroupTaskRow.group_id == group_id,
                )
                .values(status="todo", session_id=None, updated_at=_now())
            )
            session.commit()
