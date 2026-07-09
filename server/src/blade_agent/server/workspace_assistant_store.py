"""Workspace assistant session bindings — SQLAlchemy ORM 版。"""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.orm import Session

from . import db
from .db_models import ProdWorkspaceAssistantSession


class WorkspaceAssistantSessionStore:
    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._sessionmaker = db.get_sessionmaker(db_path)

    def _session(self) -> Session:
        return self._sessionmaker()

    def get_session(
        self,
        *,
        user_id: str,
        workspace_id: str,
        biz_role_id: str,
    ) -> dict[str, str | None]:
        with self._session() as s:
            row = s.execute(
                sa.select(ProdWorkspaceAssistantSession).where(
                    ProdWorkspaceAssistantSession.user_id == user_id,
                    ProdWorkspaceAssistantSession.workspace_id == workspace_id,
                    ProdWorkspaceAssistantSession.biz_role_id == biz_role_id,
                )
            ).scalar_one_or_none()
            if row is None:
                return {
                    "user_id": user_id,
                    "workspace_id": workspace_id,
                    "biz_role_id": biz_role_id,
                    "session_id": None,
                    "created_at": None,
                    "updated_at": None,
                }
            return {
                "user_id": str(row.user_id),
                "workspace_id": str(row.workspace_id),
                "biz_role_id": str(row.biz_role_id),
                "session_id": str(row.session_id),
                "created_at": str(row.created_at),
                "updated_at": str(row.updated_at),
            }

    def upsert_session(
        self,
        *,
        user_id: str,
        workspace_id: str,
        biz_role_id: str,
        session_id: str,
    ) -> dict[str, str | None]:
        now = datetime.now(timezone.utc).isoformat()
        with self._session() as s:
            stmt = db.dialect_insert(s)(ProdWorkspaceAssistantSession).values(
                user_id=user_id,
                workspace_id=workspace_id,
                biz_role_id=biz_role_id,
                session_id=session_id,
                created_at=now,
                updated_at=now,
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["user_id", "workspace_id", "biz_role_id"],
                set_={"session_id": stmt.excluded.session_id, "updated_at": stmt.excluded.updated_at},
            )
            s.execute(stmt)
            s.commit()
        return self.get_session(user_id=user_id, workspace_id=workspace_id, biz_role_id=biz_role_id)
