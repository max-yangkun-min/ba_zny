"""Quick scenario store——SQLAlchemy ORM，双 SQLite/PG。"""

from __future__ import annotations

import json
import sqlite3
import threading
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from .. import db
from ..db_models import Base, QuickScenario as QuickScenarioRow


@dataclass(frozen=True, slots=True)
class QuickScenario:
    id: int
    user_id: str
    name: str
    prompt_template: str
    skills: list[str]
    preview_urls: list[dict[str, str]]
    init_script: str
    icon: str
    created_at: str
    updated_at: str


class QuickScenarioStore:
    """SQLite/PG-backed quick scenario store. Uses the same DB as sessions."""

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
            cols = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(quick_scenarios)")}
            if "preview_urls_json" not in cols:
                conn.exec_driver_sql(
                    "ALTER TABLE quick_scenarios ADD COLUMN preview_urls_json TEXT NOT NULL DEFAULT '[]'"
                )

    def list_for_user(self, user_id: str) -> list[QuickScenario]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(
                    QuickScenarioRow.id,
                    QuickScenarioRow.user_id,
                    QuickScenarioRow.name,
                    QuickScenarioRow.prompt_template,
                    QuickScenarioRow.skills_json,
                    QuickScenarioRow.preview_urls_json,
                    QuickScenarioRow.init_script,
                    QuickScenarioRow.icon,
                    QuickScenarioRow.created_at,
                    QuickScenarioRow.updated_at,
                )
                .where(QuickScenarioRow.user_id == user_id)
                .order_by(QuickScenarioRow.created_at.desc(), QuickScenarioRow.id.desc())
            ).all()
        return [self._row_to_record(row) for row in rows]

    def create(
        self,
        *,
        user_id: str,
        name: str,
        prompt_template: str,
        skills: list[str],
        preview_urls: list[dict[str, str]],
        init_script: str,
        icon: str,
    ) -> QuickScenario:
        now = datetime.now(timezone.utc).isoformat()
        skills_json = json.dumps(skills, ensure_ascii=False)
        preview_urls_json = json.dumps(preview_urls, ensure_ascii=False)
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.insert(QuickScenarioRow).values(
                    user_id=user_id,
                    name=name,
                    prompt_template=prompt_template,
                    skills_json=skills_json,
                    preview_urls_json=preview_urls_json,
                    init_script=init_script,
                    icon=icon,
                    created_at=now,
                    updated_at=now,
                )
            )
            s.commit()
            row_id = int(db.inserted_pk(result)[0])
        return QuickScenario(
            id=row_id,
            user_id=user_id,
            name=name,
            prompt_template=prompt_template,
            skills=skills,
            preview_urls=preview_urls,
            init_script=init_script,
            icon=icon,
            created_at=now,
            updated_at=now,
        )

    def delete(self, scenario_id: int, *, user_id: str) -> bool:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(QuickScenarioRow).where(
                    QuickScenarioRow.id == scenario_id, QuickScenarioRow.user_id == user_id
                )
            )
            s.commit()
            return db.rowcount(result) > 0

    def update(
        self,
        scenario_id: int,
        *,
        user_id: str,
        name: str,
        prompt_template: str,
        skills: list[str],
        preview_urls: list[dict[str, str]],
        init_script: str,
        icon: str,
    ) -> QuickScenario | None:
        now = datetime.now(timezone.utc).isoformat()
        skills_json = json.dumps(skills, ensure_ascii=False)
        preview_urls_json = json.dumps(preview_urls, ensure_ascii=False)
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(QuickScenarioRow)
                .where(QuickScenarioRow.id == scenario_id, QuickScenarioRow.user_id == user_id)
                .values(
                    name=name,
                    prompt_template=prompt_template,
                    skills_json=skills_json,
                    preview_urls_json=preview_urls_json,
                    init_script=init_script,
                    icon=icon,
                    updated_at=now,
                )
            )
            if db.rowcount(result) <= 0:
                s.commit()
                return None
            row = s.execute(
                sa.select(
                    QuickScenarioRow.id,
                    QuickScenarioRow.user_id,
                    QuickScenarioRow.name,
                    QuickScenarioRow.prompt_template,
                    QuickScenarioRow.skills_json,
                    QuickScenarioRow.preview_urls_json,
                    QuickScenarioRow.init_script,
                    QuickScenarioRow.icon,
                    QuickScenarioRow.created_at,
                    QuickScenarioRow.updated_at,
                )
                .where(QuickScenarioRow.id == scenario_id, QuickScenarioRow.user_id == user_id)
            ).first()
            s.commit()
        if row is None:
            return None
        return self._row_to_record(row)

    def _row_to_record(self, row: Any) -> QuickScenario:
        raw_skills = row[4]
        raw_preview_urls = row[5]
        skills: list[str] = []
        preview_urls: list[dict[str, str]] = []
        if isinstance(raw_skills, str):
            try:
                decoded = json.loads(raw_skills)
            except json.JSONDecodeError:
                decoded = []
            if isinstance(decoded, list):
                skills = [str(item) for item in decoded if isinstance(item, str) and item.strip()]
        if isinstance(raw_preview_urls, str):
            try:
                decoded_preview_urls = json.loads(raw_preview_urls)
            except json.JSONDecodeError:
                decoded_preview_urls = []
            if isinstance(decoded_preview_urls, list):
                for item in decoded_preview_urls:
                    if not isinstance(item, dict):
                        continue
                    name = str(item.get("name", "")).strip()
                    url = str(item.get("url", "")).strip()
                    if not name or not url:
                        continue
                    preview_urls.append({"name": name, "url": url})

        return QuickScenario(
            id=int(row[0]),
            user_id=str(row[1]),
            name=str(row[2]),
            prompt_template=str(row[3]),
            skills=skills,
            preview_urls=preview_urls,
            init_script=str(row[6]),
            icon=str(row[7]),
            created_at=str(row[8]),
            updated_at=str(row[9]),
        )
