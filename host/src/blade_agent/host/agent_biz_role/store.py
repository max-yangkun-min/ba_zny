"""Agent biz-role template store——SQLAlchemy ORM，双 SQLite/PG。"""

from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from .. import db
from ..db_models import AgentBizRole, AgentBizRoleSolution, Base


@dataclass(frozen=True, slots=True)
class AgentBizRoleRecord:
    id: str
    user_id: str
    name: str
    icon: str
    agent_id: str
    solution_id: str
    biz_role_id: str
    agent_template: str
    initial_mode: str | None
    skills: list[str]
    skills_data: dict[str, Any]
    skills_data_raw: dict[str, str]
    init_script: str
    layout_type: str
    preview_urls: list[dict[str, str]]
    runtime_provider: str
    visibility: str
    instructions: str
    instantiated: bool
    instantiated_agent_id: str | None
    instantiated_at: str | None
    instantiate_error: str | None
    created_at: str
    updated_at: str


_ROLE_COLUMNS = (
    AgentBizRole.id,
    AgentBizRole.user_id,
    AgentBizRole.name,
    AgentBizRole.icon,
    AgentBizRole.agent_id,
    AgentBizRole.solution_id,
    AgentBizRole.biz_role_id,
    AgentBizRole.agent_template,
    AgentBizRole.initial_mode,
    AgentBizRole.skills_json,
    AgentBizRole.skills_data_json,
    AgentBizRole.skills_data_raw_json,
    AgentBizRole.init_script,
    AgentBizRole.layout_type,
    AgentBizRole.preview_urls_json,
    AgentBizRole.runtime_provider,
    AgentBizRole.visibility,
    AgentBizRole.instructions,
    AgentBizRole.instantiated,
    AgentBizRole.instantiated_agent_id,
    AgentBizRole.instantiated_at,
    AgentBizRole.instantiate_error,
    AgentBizRole.created_at,
    AgentBizRole.updated_at,
)


class AgentBizRoleStore:
    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
        self._db_path = db_path
        self._lock = threading.RLock()
        if conn is not None:
            engine = sa.create_engine(
                "sqlite://", creator=lambda: conn, poolclass=StaticPool, future=True
            )
            Base.metadata.create_all(engine, checkfirst=True)
            self._sessionmaker = sessionmaker(
                bind=engine, autoflush=False, expire_on_commit=False, future=True
            )
        else:
            self._sessionmaker = db.get_sessionmaker(db_path)
            if db.is_sqlite(db_path):
                self._ensure_sqlite_legacy_columns()

    def _ensure_sqlite_legacy_columns(self) -> None:
        engine = db.get_engine(self._db_path)
        with engine.begin() as conn:
            cols = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(agent_biz_role)")}
            for name, decl in (
                ("runtime_provider", "TEXT NOT NULL DEFAULT ''"),
                ("icon", "TEXT NOT NULL DEFAULT ''"),
                ("instantiated", "INTEGER NOT NULL DEFAULT 0"),
                ("instantiated_agent_id", "TEXT"),
                ("instantiated_at", "TEXT"),
                ("instantiate_error", "TEXT"),
            ):
                if name not in cols:
                    conn.exec_driver_sql(f"ALTER TABLE agent_biz_role ADD COLUMN {name} {decl}")

    def sync_builtin_solutions(self, items: list[dict[str, Any]]) -> int:
        now = datetime.now(timezone.utc).isoformat()
        synced = 0
        with self._lock, self._sessionmaker() as s:
            for item in items:
                solution_id = str(item.get("solution_id") or "").strip()
                if not solution_id:
                    continue
                stmt = db.dialect_insert(s)(AgentBizRoleSolution).values(
                    solution_id=solution_id,
                    solution_name=str(item.get("solution_name") or solution_id),
                    layout_type=str(item.get("layout_type") or "default"),
                    initial_mode=str(item.get("initial_mode") or "") or None,
                    role_ids_json=json.dumps(item.get("role_ids") or [], ensure_ascii=False),
                    synced_at=now,
                ).on_conflict_do_nothing(index_elements=["solution_id"])
                result = s.execute(stmt)
                synced += db.rowcount(result)
            s.commit()
            return synced

    def create(
        self,
        *,
        user_id: str,
        name: str,
        icon: str,
        agent_id: str | None,
        solution_id: str,
        biz_role_id: str,
        agent_template: str,
        initial_mode: str | None,
        skills: list[str],
        skills_data: dict[str, Any],
        skills_data_raw: dict[str, str],
        init_script: str,
        layout_type: str,
        preview_urls: list[dict[str, str]],
        runtime_provider: str,
        visibility: str,
        instructions: str,
    ) -> AgentBizRoleRecord:
        now = datetime.now(timezone.utc).isoformat()
        record_id = f"abr_{uuid.uuid4().hex[:12]}"
        resolved_agent_id = (agent_id or "").strip() or f"agent_{uuid.uuid4().hex[:12]}"
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.insert(AgentBizRole).values(
                    id=record_id,
                    user_id=user_id,
                    name=name,
                    icon=icon,
                    agent_id=resolved_agent_id,
                    solution_id=solution_id,
                    biz_role_id=biz_role_id,
                    agent_template=agent_template,
                    initial_mode=initial_mode,
                    skills_json=json.dumps(skills, ensure_ascii=False),
                    skills_data_json=json.dumps(skills_data, ensure_ascii=False),
                    skills_data_raw_json=json.dumps(skills_data_raw, ensure_ascii=False),
                    init_script=init_script,
                    layout_type=layout_type,
                    preview_urls_json=json.dumps(preview_urls, ensure_ascii=False),
                    runtime_provider=runtime_provider,
                    visibility=visibility,
                    instructions=instructions,
                    instantiated=False,
                    instantiated_agent_id=None,
                    instantiated_at=None,
                    instantiate_error=None,
                    created_at=now,
                    updated_at=now,
                )
            )
            s.commit()
        return self.get(record_id, user_id=user_id)

    def set_instantiation_result(
        self,
        record_id: str,
        *,
        user_id: str,
        instantiated: bool,
        instantiated_agent_id: str | None,
        instantiate_error: str | None,
    ) -> AgentBizRoleRecord:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(AgentBizRole)
                .where(AgentBizRole.id == record_id, AgentBizRole.user_id == user_id)
                .values(
                    instantiated=instantiated,
                    instantiated_agent_id=(instantiated_agent_id or "").strip() or None,
                    instantiated_at=now if instantiated else None,
                    instantiate_error=(instantiate_error or "").strip() or None,
                    updated_at=now,
                )
            )
            if db.rowcount(result) == 0:
                s.rollback()
                raise KeyError(record_id)
            s.commit()
        return self.get(record_id, user_id=user_id)

    def update(
        self,
        record_id: str,
        *,
        user_id: str,
        name: str,
        icon: str,
        solution_id: str,
        biz_role_id: str,
        agent_template: str,
        initial_mode: str | None,
        skills: list[str],
        skills_data: dict[str, Any],
        skills_data_raw: dict[str, str],
        init_script: str,
        layout_type: str,
        preview_urls: list[dict[str, str]],
        runtime_provider: str,
    ) -> AgentBizRoleRecord:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(AgentBizRole)
                .where(AgentBizRole.id == record_id, AgentBizRole.user_id == user_id)
                .values(
                    name=name,
                    icon=icon,
                    solution_id=solution_id,
                    biz_role_id=biz_role_id,
                    agent_template=agent_template,
                    initial_mode=initial_mode,
                    skills_json=json.dumps(skills, ensure_ascii=False),
                    skills_data_json=json.dumps(skills_data, ensure_ascii=False),
                    skills_data_raw_json=json.dumps(skills_data_raw, ensure_ascii=False),
                    init_script=init_script,
                    layout_type=layout_type,
                    preview_urls_json=json.dumps(preview_urls, ensure_ascii=False),
                    runtime_provider=runtime_provider,
                    updated_at=now,
                )
            )
            if db.rowcount(result) == 0:
                s.rollback()
                raise KeyError(record_id)
            s.commit()
        return self.get(record_id, user_id=user_id)

    def delete(self, record_id: str, *, user_id: str) -> None:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(AgentBizRole).where(
                    AgentBizRole.id == record_id, AgentBizRole.user_id == user_id
                )
            )
            if db.rowcount(result) == 0:
                s.rollback()
                raise KeyError(record_id)
            s.commit()

    def list_for_user(self, user_id: str) -> list[AgentBizRoleRecord]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_ROLE_COLUMNS)
                .where(AgentBizRole.user_id == user_id)
                .order_by(AgentBizRole.created_at.desc(), AgentBizRole.id.desc())
            ).all()
        return [self._row_to_record(row) for row in rows]

    def get(self, record_id: str, *, user_id: str) -> AgentBizRoleRecord:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_ROLE_COLUMNS).where(
                    AgentBizRole.id == record_id, AgentBizRole.user_id == user_id
                )
            ).first()
        if row is None:
            raise KeyError(record_id)
        return self._row_to_record(row)

    def _row_to_record(self, row: Any) -> AgentBizRoleRecord:
        def _decode_list(value: object) -> list[Any]:
            if not isinstance(value, str):
                return []
            try:
                decoded = json.loads(value)
            except json.JSONDecodeError:
                return []
            return decoded if isinstance(decoded, list) else []

        def _decode_dict(value: object) -> dict[str, Any]:
            if not isinstance(value, str):
                return {}
            try:
                decoded = json.loads(value)
            except json.JSONDecodeError:
                return {}
            return decoded if isinstance(decoded, dict) else {}

        preview_urls: list[dict[str, str]] = []
        for item in _decode_list(row[14]):
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "").strip()
            url = str(item.get("url") or "").strip()
            if name and url:
                preview_urls.append({"name": name, "url": url})

        skills = [str(item).strip() for item in _decode_list(row[9]) if str(item).strip()]
        skills_data_raw = {
            str(key): str(value)
            for key, value in _decode_dict(row[11]).items()
        }
        return AgentBizRoleRecord(
            id=str(row[0]),
            user_id=str(row[1]),
            name=str(row[2]),
            icon=str(row[3]),
            agent_id=str(row[4]),
            solution_id=str(row[5]),
            biz_role_id=str(row[6]),
            agent_template=str(row[7]),
            initial_mode=(str(row[8]) if row[8] is not None else None),
            skills=skills,
            skills_data=_decode_dict(row[10]),
            skills_data_raw=skills_data_raw,
            init_script=str(row[12]),
            layout_type=str(row[13]),
            preview_urls=preview_urls,
            runtime_provider=str(row[15]),
            visibility=str(row[16]),
            instructions=str(row[17]),
            instantiated=bool(row[18]),
            instantiated_agent_id=str(row[19]) if row[19] is not None else None,
            instantiated_at=str(row[20]) if row[20] is not None else None,
            instantiate_error=str(row[21]) if row[21] is not None else None,
            created_at=str(row[22]),
            updated_at=str(row[23]),
        )
