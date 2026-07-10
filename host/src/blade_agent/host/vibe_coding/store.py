"""Vibe coding session config store — SQLAlchemy ORM, dual SQLite/PG."""

from __future__ import annotations

import sqlite3
import threading
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from sqlalchemy import exc as sa_exc
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from .. import db
from ..db_models import Base, SessionRow
from ..db_models import VibeCodingConfig as VibeCodingConfigRow
from ..db_models import VibeCodingDeploy as VibeCodingDeployRow


@dataclass(frozen=True, slots=True)
class VibeCodingConfig:
    session_id: str
    name: str
    coding_template: str
    test_port: int
    deploy_port: int | None
    deploy_version: str | None
    max_version: str | None
    test_service: str | None
    deploy_service: str | None


@dataclass(frozen=True, slots=True)
class VibeCodingDeployRecord:
    version: str
    release_path: str
    note: str | None
    created_at: str


_CONFIG_COLUMNS = (
    VibeCodingConfigRow.session_id,
    VibeCodingConfigRow.name,
    VibeCodingConfigRow.coding_template,
    VibeCodingConfigRow.test_port,
    VibeCodingConfigRow.deploy_port,
    VibeCodingConfigRow.deploy_version,
    VibeCodingConfigRow.max_version,
    VibeCodingConfigRow.test_service,
    VibeCodingConfigRow.deploy_service,
)

_DEPLOY_COLUMNS = (
    VibeCodingDeployRow.version,
    VibeCodingDeployRow.release_path,
    VibeCodingDeployRow.note,
    VibeCodingDeployRow.created_at,
)


class VibeCodingConfigStore:
    """Vibe coding config store. Shares the sessions DB (SQLite or PG)."""

    _PORT_RANGE_START = 21000
    _PORT_RANGE_END = 23000
    _DEPLOY_PORT_RANGE_START = 23001
    _DEPLOY_PORT_RANGE_END = 25000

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

    # ------------------------------------------------------------------
    # SQLite 存量库补列（PG 空库不需要，由 Alembic 全量建表）
    # ------------------------------------------------------------------

    def _ensure_sqlite_legacy_columns(self) -> None:
        engine = db.get_engine(self._db_path)
        with engine.begin() as conn:
            cols = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(vibe_coding_config)")}
            for name, decl in (
                ("coding_template", "TEXT"),
                ("deploy_version", "TEXT"),
                ("max_version", "TEXT"),
            ):
                if name not in cols:
                    conn.exec_driver_sql(f"ALTER TABLE vibe_coding_config ADD COLUMN {name} {decl}")
            deploy_cols = {
                row[1] for row in conn.exec_driver_sql("PRAGMA table_info(vibe_coding_deploy)")
            }
            if "note" not in deploy_cols:
                conn.exec_driver_sql("ALTER TABLE vibe_coding_deploy ADD COLUMN note TEXT")

    # ------------------------------------------------------------------
    # Port allocation helpers
    # ------------------------------------------------------------------

    def _lock_ports(self, s: Session) -> None:
        """跨进程串行化端口分配段（SQLite 单进程靠 self._lock 已足够）。"""
        if db.is_postgresql(s):
            s.execute(sa.text("SELECT pg_advisory_xact_lock(:k)"), {"k": db.PG_VIBE_PORT_LOCK_KEY})

    # ------------------------------------------------------------------

    def create(
        self,
        session_id: str,
        name: str,
        coding_template: str,
        test_port: int | None,
        deploy_port: int | None = None,
        deploy_version: str | None = None,
        max_version: str | None = None,
        test_service: str | None = None,
        deploy_service: str | None = None,
    ) -> VibeCodingConfig:
        """Insert a new config row. Auto-allocates test_port if not given."""
        with self._lock, self._sessionmaker() as s:
            self._lock_ports(s)
            if test_port is None:
                used_ports: set[int] = set()
                for row in s.execute(
                    sa.select(VibeCodingConfigRow.test_port, VibeCodingConfigRow.deploy_port)
                ).all():
                    if row[0] is not None:
                        used_ports.add(int(row[0]))
                    if row[1] is not None:
                        used_ports.add(int(row[1]))
                allocated: int | None = None
                for port in range(self._PORT_RANGE_START, self._PORT_RANGE_END + 1):
                    if port not in used_ports:
                        allocated = port
                        break
                if allocated is None:
                    s.rollback()
                    raise RuntimeError(
                        f"No available port in range "
                        f"{self._PORT_RANGE_START}-{self._PORT_RANGE_END}"
                    )
                test_port = allocated
            s.execute(
                sa.insert(VibeCodingConfigRow).values(
                    session_id=session_id,
                    name=name,
                    coding_template=coding_template,
                    test_port=test_port,
                    deploy_port=deploy_port,
                    deploy_version=deploy_version,
                    max_version=max_version,
                    test_service=test_service,
                    deploy_service=deploy_service,
                )
            )
            s.commit()
        return VibeCodingConfig(
            session_id=session_id,
            name=name,
            coding_template=coding_template,
            test_port=test_port,
            deploy_port=deploy_port,
            deploy_version=deploy_version,
            max_version=max_version,
            test_service=test_service,
            deploy_service=deploy_service,
        )

    def list_for_user(self, user_id: str) -> list[VibeCodingConfig]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_CONFIG_COLUMNS)
                .select_from(VibeCodingConfigRow)
                .join(SessionRow, SessionRow.id == VibeCodingConfigRow.session_id)
                .where(SessionRow.user_id == user_id)
            ).all()
        return [self._row_to_config(row) for row in rows]

    def get(self, session_id: str) -> VibeCodingConfig | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_CONFIG_COLUMNS).where(VibeCodingConfigRow.session_id == session_id)
            ).first()
        if row is None:
            return None
        return self._row_to_config(row)

    def get_or_allocate_deploy_port(self, session_id: str) -> int:
        """Return existing deploy port for session, or allocate one if missing."""
        with self._lock, self._sessionmaker() as s:
            self._lock_ports(s)
            row = s.execute(
                sa.select(VibeCodingConfigRow.deploy_port).where(
                    VibeCodingConfigRow.session_id == session_id
                )
            ).first()
            if row is None:
                s.rollback()
                raise RuntimeError(f"Session not found: {session_id}")
            if row[0] is not None:
                return int(row[0])

            used_ports = {
                int(port)
                for (port,) in s.execute(
                    sa.select(VibeCodingConfigRow.deploy_port).where(
                        VibeCodingConfigRow.deploy_port.isnot(None)
                    )
                ).all()
            }
            allocated: int | None = None
            for port in range(
                self._DEPLOY_PORT_RANGE_START,
                self._DEPLOY_PORT_RANGE_END + 1,
            ):
                if port not in used_ports:
                    allocated = port
                    break
            if allocated is None:
                s.rollback()
                raise RuntimeError(
                    f"No available deploy port in range "
                    f"{self._DEPLOY_PORT_RANGE_START}-{self._DEPLOY_PORT_RANGE_END}"
                )
            s.execute(
                sa.update(VibeCodingConfigRow)
                .where(VibeCodingConfigRow.session_id == session_id)
                .values(deploy_port=allocated)
            )
            s.commit()
            return allocated

    def set_deploy_meta(
        self,
        session_id: str,
        deploy_version: str | None = None,
        max_version: str | None = None,
        deploy_service: str | None = None,
    ) -> None:
        values: dict[str, str] = {}
        if deploy_version is not None:
            values["deploy_version"] = deploy_version
        if max_version is not None:
            values["max_version"] = max_version
        if deploy_service is not None:
            values["deploy_service"] = deploy_service
        if not values:
            return
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(VibeCodingConfigRow)
                .where(VibeCodingConfigRow.session_id == session_id)
                .values(**values)
            )
            if db.rowcount(result) == 0:
                s.rollback()
                raise RuntimeError(f"Session not found: {session_id}")
            s.commit()

    def create_deploy_record(
        self,
        session_id: str,
        version: str,
        release_path: str,
        note: str | None = None,
    ) -> None:
        # vibe_coding_deploy.created_at 原 SQLite DDL: DEFAULT (datetime('now'))——
        # SQLite 专属函数，不可移植；ORM 模型不带 server_default，这里应用层写入。
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, self._sessionmaker() as s:
            try:
                s.execute(
                    sa.insert(VibeCodingDeployRow).values(
                        session_id=session_id,
                        version=version,
                        release_path=release_path,
                        note=note,
                        created_at=now,
                    )
                )
            except sa_exc.IntegrityError as exc:
                s.rollback()
                raise RuntimeError(
                    f"Deploy version {version} already exists for session {session_id}"
                ) from exc
            s.commit()

    def list_deploy_records(self, session_id: str) -> list[VibeCodingDeployRecord]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_DEPLOY_COLUMNS)
                .where(VibeCodingDeployRow.session_id == session_id)
                .order_by(VibeCodingDeployRow.created_at.desc(), VibeCodingDeployRow.id.desc())
            ).all()
        return [self._row_to_deploy_record(row) for row in rows]

    def get_deploy_record(self, session_id: str, version: str) -> VibeCodingDeployRecord | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_DEPLOY_COLUMNS).where(
                    VibeCodingDeployRow.session_id == session_id,
                    VibeCodingDeployRow.version == version,
                )
            ).first()
        if row is None:
            return None
        return self._row_to_deploy_record(row)

    def delete_deploy_record(self, session_id: str, version: str) -> str | None:
        """Delete one deploy record and return its release path."""
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.select(VibeCodingDeployRow.release_path).where(
                    VibeCodingDeployRow.session_id == session_id,
                    VibeCodingDeployRow.version == version,
                )
            ).first()
            if row is None:
                return None
            release_path = str(row[0])

            deleted = db.rowcount(
                s.execute(
                    sa.delete(VibeCodingDeployRow).where(
                        VibeCodingDeployRow.session_id == session_id,
                        VibeCodingDeployRow.version == version,
                    )
                )
            )
            if deleted == 0:
                s.rollback()
                return None

            config = s.execute(
                sa.select(VibeCodingConfigRow.deploy_version, VibeCodingConfigRow.max_version).where(
                    VibeCodingConfigRow.session_id == session_id
                )
            ).first()
            if config is None:
                s.rollback()
                raise RuntimeError(f"Session config not found: {session_id}")
            config_deploy_version, config_max_version = config

            latest_row = s.execute(
                sa.select(VibeCodingDeployRow.version)
                .where(VibeCodingDeployRow.session_id == session_id)
                .order_by(VibeCodingDeployRow.created_at.desc(), VibeCodingDeployRow.id.desc())
                .limit(1)
            ).first()
            latest_version = latest_row[0] if latest_row else None

            update_values: dict[str, str | None] = {}
            if config_max_version == version:
                update_values["max_version"] = latest_version
            if config_deploy_version == version:
                update_values["deploy_version"] = latest_version
            if update_values:
                s.execute(
                    sa.update(VibeCodingConfigRow)
                    .where(VibeCodingConfigRow.session_id == session_id)
                    .values(**update_values)
                )

            s.commit()
        return release_path

    def delete(self, session_id: str) -> bool:
        with self._lock, self._sessionmaker() as s:
            s.execute(sa.delete(VibeCodingDeployRow).where(VibeCodingDeployRow.session_id == session_id))
            result = s.execute(
                sa.delete(VibeCodingConfigRow).where(VibeCodingConfigRow.session_id == session_id)
            )
            s.commit()
        return db.rowcount(result) > 0

    @staticmethod
    def _row_to_config(row: Sequence[Any]) -> VibeCodingConfig:
        (
            sid,
            name,
            coding_template,
            test_port,
            deploy_port,
            deploy_version,
            max_version,
            test_service,
            deploy_service,
        ) = row
        return VibeCodingConfig(
            session_id=str(sid),
            name=str(name) if name is not None else "",
            coding_template=str(coding_template) if coding_template is not None else "",
            test_port=int(test_port),
            deploy_port=int(deploy_port) if deploy_port is not None else None,
            deploy_version=str(deploy_version) if deploy_version is not None else None,
            max_version=str(max_version) if max_version is not None else None,
            test_service=str(test_service) if test_service is not None else None,
            deploy_service=str(deploy_service) if deploy_service is not None else None,
        )

    @staticmethod
    def _row_to_deploy_record(row: Sequence[Any]) -> VibeCodingDeployRecord:
        version, release_path, note, created_at = row
        return VibeCodingDeployRecord(
            version=str(version),
            release_path=str(release_path),
            note=str(note) if note is not None else None,
            created_at=str(created_at),
        )
