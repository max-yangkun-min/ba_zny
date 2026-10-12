"""Topic membership and ordinary chat groups.

Authorization is exclusively chat_group_member.role. Keep the role semantics in
sync with ba/internal/host/topicassets/store.go requireRole: absent members get
404, weaker roles get 403.
"""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Literal, cast
from uuid import uuid4

import sqlalchemy as sa
from sqlalchemy.orm import Session

from .. import db
from ..db_models import (
    ChatGroupMemberRow,
    ChatGroupRow,
    SessionIndexMigrationRow,
    SessionRow,
)
from ..solutions import BuiltinSolutionRef, SessionSolutionIdentity
from ..solutions.constants import BUILTIN_SOLUTION_IDS, GENERAL_CHAT_SOLUTION_ID
from ..worker_roles import prepare_once
from ._index_models import ChatGroup

TopicRole = Literal["viewer", "editor", "owner"]
_ROLE_LEVEL = {"viewer": 0, "editor": 1, "owner": 2}
_MEMBER_MIGRATION = "chat-group-members-v1"


class TopicAccessError(ValueError):
    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def require_topic_role(
    group_id: str,
    user_id: str,
    minimum: TopicRole = "viewer",
    *,
    session: Session,
) -> TopicRole:
    """The single Python topic guard, also exposed by ChatGroupStore."""
    role = session.execute(
        sa.select(ChatGroupMemberRow.role).where(
            ChatGroupMemberRow.group_id == group_id,
            ChatGroupMemberRow.user_id == user_id,
        )
    ).scalar_one_or_none()
    if role not in _ROLE_LEVEL:
        raise TopicAccessError(404, "主题不存在")
    if _ROLE_LEVEL[role] < _ROLE_LEVEL[minimum]:
        raise TopicAccessError(403, "没有操作此主题的权限")
    return cast(TopicRole, role)


def lock_topic(session: Session, group_id: str) -> bool:
    """Write-lock the parent before re-reading membership in a fresh statement.

    This works on SQLite and PG, including after a different worker removes a
    member while this transaction waits. Do not put membership in the UPDATE's
    subquery: its pre-lock snapshot could still contain the removed member.
    """
    return bool(
        db.rowcount(
            session.execute(
                sa.update(ChatGroupRow)
                .where(
                    ChatGroupRow.id == group_id,
                )
                .values(updated_at=ChatGroupRow.updated_at)
            )
        )
    )


def claim_group(session: Session, group_id: str, user_id: str | None) -> bool:
    if not user_id or not lock_topic(session, group_id):
        return False
    try:
        require_topic_role(group_id, user_id, session=session)
    except TopicAccessError:
        return False
    return True


def validate_group_session(
    group_id: str | None, solution_id: str | None, template_id: str | None,
    *, solution_identity: SessionSolutionIdentity | None = None,
) -> None:
    # Custom assistant Solutions can collaborate in a group workspace. Built-in
    # specialized Solutions and legacy factories retain their isolated workspace.
    source = solution_identity.source_ref if solution_identity is not None else None
    specialized_builtin = (
        isinstance(source, BuiltinSolutionRef) and source.name != GENERAL_CHAT_SOLUTION_ID
        if solution_identity is not None
        else solution_id in BUILTIN_SOLUTION_IDS - {GENERAL_CHAT_SOLUTION_ID}
    )
    if group_id is not None and (
        specialized_builtin
        or template_id not in (None, "", "default")
    ):
        raise ValueError("工厂/Solution 会话不能加入主题")


def _group(row: ChatGroupRow, count: int, role: str, members: int) -> ChatGroup:
    return ChatGroup(
        id=str(row.id),
        user_id=str(row.user_id),
        name=str(row.name),
        instructions=str(row.instructions or ""),
        created_at=datetime.fromisoformat(str(row.created_at).replace("Z", "+00:00")),
        updated_at=datetime.fromisoformat(str(row.updated_at).replace("Z", "+00:00")),
        session_count=count,
        initiator=str(row.initiator) if row.initiator is not None else None,
        role=role,
        member_count=members,
    )


class ChatGroupStore:
    def __init__(self, workspace: Path) -> None:
        self._sessionmaker = db.get_sessionmaker(workspace / ".sessions.db")
        if db.is_sqlite(workspace / ".sessions.db"):
            prepare_once(
                workspace_root=workspace,
                key=_MEMBER_MIGRATION,
                prepare=self._backfill_sqlite_owners,
                fingerprint_of=self._migration_fingerprint,
            )

    def _migration_fingerprint(self) -> str:
        with self._sessionmaker() as session:
            marker = session.get(SessionIndexMigrationRow, _MEMBER_MIGRATION)
            return str(marker.version) if marker else "missing"

    def _backfill_sqlite_owners(self) -> None:
        # The durable marker makes creator-based migration strictly one-time.
        # BEGIN IMMEDIATE also serializes prepare_once's timeout fallback.
        with self._sessionmaker() as session:
            session.execute(sa.text("BEGIN IMMEDIATE"))
            if session.get(SessionIndexMigrationRow, _MEMBER_MIGRATION) is None:
                session.execute(
                    sa.text("""
                    INSERT OR IGNORE INTO chat_group_member
                    (group_id, user_id, role, added_by, added_at)
                    SELECT id, user_id, 'owner', user_id, created_at FROM chat_groups
                    WHERE NOT EXISTS (
                        SELECT 1 FROM chat_group_member WHERE group_id = chat_groups.id
                    )
                """)
                )
                session.add(
                    SessionIndexMigrationRow(
                        name=_MEMBER_MIGRATION, version=1, applied_at=_now()
                    )
                )
            session.commit()

    def require_topic_role(
        self, group_id: str, user_id: str, minimum: TopicRole = "viewer"
    ) -> TopicRole:
        with self._sessionmaker() as session:
            return require_topic_role(group_id, user_id, minimum, session=session)

    def list(self, user_id: str) -> list[ChatGroup]:
        own_count = (
            sa.select(sa.func.count())
            .select_from(SessionRow)
            .where(
                SessionRow.chat_group_id == ChatGroupRow.id,
                SessionRow.user_id == user_id,
            )
            .correlate(ChatGroupRow)
            .scalar_subquery()
        )
        member_count = (
            sa.select(sa.func.count())
            .select_from(ChatGroupMemberRow)
            .where(
                ChatGroupMemberRow.group_id == ChatGroupRow.id,
            )
            .correlate(ChatGroupRow)
            .scalar_subquery()
        )
        with self._sessionmaker() as session:
            rows = session.execute(
                sa.select(
                    ChatGroupRow, ChatGroupMemberRow.role, own_count, member_count
                )
                .join(
                    ChatGroupMemberRow, ChatGroupMemberRow.group_id == ChatGroupRow.id
                )
                .where(ChatGroupMemberRow.user_id == user_id)
                .order_by(ChatGroupRow.updated_at.desc())
            ).all()
            return [
                _group(row, int(count), role, int(members))
                for row, role, count, members in rows
            ]

    def get(self, group_id: str, user_id: str | None = None) -> ChatGroup | None:
        with self._sessionmaker() as session:
            row = session.get(ChatGroupRow, group_id)
            if row is None:
                return None
            if user_id is None:
                # Internal lookup only; authorization callers must supply user_id.
                role = "owner"
            else:
                try:
                    role = require_topic_role(group_id, user_id, session=session)
                except TopicAccessError:
                    return None
            count = session.execute(
                sa.select(sa.func.count())
                .select_from(SessionRow)
                .where(
                    SessionRow.chat_group_id == group_id,
                    SessionRow.user_id == user_id,
                )
            ).scalar_one()
            members = session.execute(
                sa.select(sa.func.count())
                .select_from(ChatGroupMemberRow)
                .where(
                    ChatGroupMemberRow.group_id == group_id,
                )
            ).scalar_one()
            return _group(row, int(count), role, int(members))

    def create(
        self,
        user_id: str,
        name: str,
        instructions: str = "",
        *,
        initiator: str | None = None,
    ) -> ChatGroup:
        group_id, now = str(uuid4()), _now()
        with self._sessionmaker() as session:
            session.execute(
                sa.insert(ChatGroupRow).values(
                    id=group_id,
                    user_id=user_id,
                    name=name,
                    instructions=instructions,
                    initiator=initiator,
                    created_at=now,
                    updated_at=now,
                )
            )
            session.execute(
                sa.insert(ChatGroupMemberRow).values(
                    group_id=group_id,
                    user_id=user_id,
                    role="owner",
                    added_by=user_id,
                    added_at=now,
                )
            )
            session.commit()
        return self.get(group_id, user_id)  # type: ignore[return-value]

    def update(
        self,
        group_id: str,
        user_id: str,
        *,
        name: str | None = None,
        instructions: str | None = None,
    ) -> ChatGroup | None:
        with self._sessionmaker() as session:
            lock_topic(session, group_id)
            require_topic_role(group_id, user_id, "editor", session=session)
            values: dict[str, object] = {"updated_at": _now()}
            if name is not None:
                values["name"] = name
            if instructions is not None:
                values["instructions"] = instructions
            session.execute(
                sa.update(ChatGroupRow)
                .where(ChatGroupRow.id == group_id)
                .values(**values)
            )
            session.commit()
        return self.get(group_id, user_id)

    def list_members(self, group_id: str, user_id: str) -> list[dict[str, str]]:
        with self._sessionmaker() as session:
            require_topic_role(group_id, user_id, session=session)
            rows = session.execute(
                sa.select(ChatGroupMemberRow)
                .where(
                    ChatGroupMemberRow.group_id == group_id,
                )
                .order_by(
                    sa.case((ChatGroupMemberRow.role == "owner", 0), else_=1),
                    ChatGroupMemberRow.added_at,
                )
            ).scalars()
            return [
                {
                    key: getattr(row, key)
                    for key in ("user_id", "role", "added_by", "added_at")
                }
                for row in rows
            ]

    def add_members(
        self, group_id: str, user_id: str, member_ids: list[str], role: str
    ) -> None:
        if role not in ("editor", "viewer"):
            raise ValueError("只能邀请可编辑或只读成员")
        with self._sessionmaker() as session:
            lock_topic(session, group_id)
            require_topic_role(group_id, user_id, "owner", session=session)
            for member_id in dict.fromkeys(member_ids):
                if session.get(ChatGroupMemberRow, (group_id, member_id)) is None:
                    session.add(
                        ChatGroupMemberRow(
                            group_id=group_id,
                            user_id=member_id,
                            role=role,
                            added_by=user_id,
                            added_at=_now(),
                        )
                    )
            session.commit()

    def update_member(
        self, group_id: str, user_id: str, member_id: str, role: str
    ) -> None:
        if role not in ("editor", "viewer"):
            raise ValueError("只能设置可编辑或只读角色")
        with self._sessionmaker() as session:
            lock_topic(session, group_id)
            require_topic_role(group_id, user_id, "owner", session=session)
            row = session.get(ChatGroupMemberRow, (group_id, member_id))
            if row is None:
                raise TopicAccessError(404, "成员不存在")
            if str(row.role) == "owner":
                raise TopicAccessError(409, "不能修改主题所有者的角色")
            session.execute(
                sa.update(ChatGroupMemberRow)
                .where(
                    ChatGroupMemberRow.group_id == group_id,
                    ChatGroupMemberRow.user_id == member_id,
                )
                .values(role=role)
            )
            session.commit()

    def remove_member(self, group_id: str, user_id: str, member_id: str) -> None:
        with self._sessionmaker() as session:
            lock_topic(session, group_id)
            require_topic_role(
                group_id,
                user_id,
                "viewer" if user_id == member_id else "owner",
                session=session,
            )
            row = session.get(ChatGroupMemberRow, (group_id, member_id))
            if row is None:
                raise TopicAccessError(404, "成员不存在")
            if str(row.role) == "owner":
                raise TopicAccessError(409, "主题所有者不能退出，请删除主题")
            session.execute(
                sa.update(SessionRow)
                .where(
                    SessionRow.chat_group_id == group_id,
                    SessionRow.user_id == member_id,
                )
                .values(chat_group_id=None)
            )
            session.delete(row)
            session.commit()

    def delete(self, group_id: str, user_id: str) -> bool:
        with self._sessionmaker.begin() as session:
            lock_topic(session, group_id)
            try:
                require_topic_role(group_id, user_id, "owner", session=session)
            except TopicAccessError as exc:
                if exc.status_code == 404:
                    return False
                raise
            if (
                session.execute(
                    sa.select(SessionRow.id)
                    .where(
                        SessionRow.chat_group_id == group_id,
                        SessionRow.user_id == user_id,
                    )
                    .limit(1)
                ).first()
                is not None
            ):
                raise ValueError("主题中出现了新的对话，请重试删除。")
            session.execute(
                sa.update(SessionRow)
                .where(SessionRow.chat_group_id == group_id)
                .values(chat_group_id=None)
            )
            # Detachment and topic deletion commit together. Files are cleaned
            # only after this succeeds, so a DB failure leaves a usable topic.
            result = session.execute(
                sa.delete(ChatGroupRow).where(ChatGroupRow.id == group_id)
            )
            return bool(db.rowcount(result))
