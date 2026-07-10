"""Software factory v2 project store——SQLAlchemy ORM，双 SQLite/PG。

行为变更（见 docs/specs/260710-host-pg-migration/03-六个业务store.md §3）：现网连接
从未开 ``PRAGMA foreign_keys=ON``（旧 ``_connection()`` 只开 WAL），DDL 里声明的
``ON DELETE CASCADE``/``SET NULL`` 从未真正生效；共享 engine 后 SQLite/PG 都会真正
强制外键约束，``delete_for_user`` 删除 project 时子行（session/agent_config/task）
会被数据库级联删除。
"""

from __future__ import annotations

import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from .. import db
from ..db_models import Base
from ..db_models import FactoryV2AgentConfig as AgentConfigRow
from ..db_models import FactoryV2Project as ProjectRow
from ..db_models import FactoryV2Session as SessionRow
from ..db_models import FactoryV2Task as TaskRow
from .models import FactoryV2AgentConfig, FactoryV2Project, FactoryV2Session, FactoryV2Task


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


_PROJECT_COLUMNS = (
    ProjectRow.id,
    ProjectRow.user_id,
    ProjectRow.name,
    ProjectRow.description,
    ProjectRow.dir_path,
    ProjectRow.create_mode,
    ProjectRow.gitea_repo,
    ProjectRow.status,
    ProjectRow.created_at,
    ProjectRow.updated_at,
)

_AGENT_CONFIG_COLUMNS = (
    AgentConfigRow.id,
    AgentConfigRow.project_id,
    AgentConfigRow.agent_key,
    AgentConfigRow.alias,
    AgentConfigRow.solution_id,
    AgentConfigRow.biz_role_id,
    AgentConfigRow.sort_order,
    AgentConfigRow.created_at,
    AgentConfigRow.updated_at,
)

_TASK_COLUMNS = (
    TaskRow.id,
    TaskRow.project_id,
    TaskRow.title,
    TaskRow.description,
    TaskRow.status,
    TaskRow.assignee_type,
    TaskRow.assignee_name,
    TaskRow.agent_config_id,
    TaskRow.session_id,
    TaskRow.solution_id,
    TaskRow.biz_role_id,
    TaskRow.created_at,
    TaskRow.updated_at,
)

_SESSION_COLUMNS = (
    SessionRow.id,
    SessionRow.project_id,
    SessionRow.session_id,
    SessionRow.session_type,
    SessionRow.label,
    SessionRow.solution_id,
    SessionRow.biz_role_id,
    SessionRow.created_at,
)


def _row_to_project(row: Any) -> FactoryV2Project:
    return FactoryV2Project(
        id=int(row[0]),
        user_id=str(row[1]),
        name=str(row[2]),
        description=str(row[3]),
        dir_path=str(row[4]),
        create_mode=str(row[5]),
        gitea_repo=str(row[6]),
        status=str(row[7]),
        created_at=str(row[8]),
        updated_at=str(row[9]),
    )


def _row_to_agent_config(row: Any) -> FactoryV2AgentConfig:
    return FactoryV2AgentConfig(
        id=int(row[0]),
        project_id=int(row[1]),
        agent_key=str(row[2]),
        alias=str(row[3]),
        solution_id=str(row[4]),
        biz_role_id=str(row[5]),
        sort_order=int(row[6]),
        created_at=str(row[7]),
        updated_at=str(row[8]),
    )


def _row_to_task(row: Any) -> FactoryV2Task:
    return FactoryV2Task(
        id=int(row[0]),
        project_id=int(row[1]),
        title=str(row[2]),
        description=str(row[3]),
        status=str(row[4]),
        assignee_type=str(row[5]),
        assignee_name=str(row[6]),
        agent_config_id=int(row[7]) if row[7] is not None else None,
        session_id=str(row[8]) if row[8] is not None else None,
        solution_id=str(row[9]) if row[9] is not None else None,
        biz_role_id=str(row[10]) if row[10] is not None else None,
        created_at=str(row[11]),
        updated_at=str(row[12]),
    )


def _row_to_session(row: Any) -> FactoryV2Session:
    return FactoryV2Session(
        id=int(row[0]),
        project_id=int(row[1]),
        session_id=str(row[2]),
        session_type=str(row[3]),
        label=str(row[4]),
        solution_id=str(row[5]),
        biz_role_id=str(row[6]),
        created_at=str(row[7]),
    )


_DEFAULT_AGENTS = [
    ("bladeai", "BladeAI", "", "", 0),
    ("requirements", "需求分析智能体", "software_factory", "sf_prd", 1),
    ("ui_design", "UI设计智能体", "software_factory", "sf_ui_design", 2),
    ("coding", "代码开发智能体", "vibe-coding-v2", "", 3),
]

_UNSET = object()


class FactoryV2Store:
    """SQLite/PG-backed project store for factory v2."""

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
            cols = {
                row[1] for row in conn.exec_driver_sql("PRAGMA table_info(software_factory_v2_task)")
            }
            if "description" not in cols:
                conn.exec_driver_sql(
                    "ALTER TABLE software_factory_v2_task ADD COLUMN description TEXT NOT NULL DEFAULT ''"
                )

    # ── CRUD ────────────────────────────────────────────────────────────────

    def list_for_user(self, user_id: str) -> list[FactoryV2Project]:
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_PROJECT_COLUMNS)
                .where(ProjectRow.user_id == user_id)
                .order_by(ProjectRow.created_at.desc())
            ).all()
            return [_row_to_project(r) for r in rows]

    def get_for_user(self, project_id: int, user_id: str) -> FactoryV2Project | None:
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS).where(
                    ProjectRow.id == project_id, ProjectRow.user_id == user_id
                )
            ).first()
            return _row_to_project(row) if row else None

    def create(
        self,
        user_id: str,
        name: str,
        description: str,
        dir_path: str,
        create_mode: str,
        gitea_repo: str = "",
    ) -> FactoryV2Project:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.insert(ProjectRow).values(
                    user_id=user_id,
                    name=name,
                    description=description,
                    dir_path=dir_path,
                    create_mode=create_mode,
                    gitea_repo=gitea_repo,
                    status="pending",
                    created_at=now,
                    updated_at=now,
                )
            )
            project_id = int(db.inserted_pk(result)[0])
            self.seed_default_agents(project_id, s)
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS).where(
                    ProjectRow.id == project_id, ProjectRow.user_id == user_id
                )
            ).first()
            s.commit()
            assert row is not None
            return _row_to_project(row)

    def update_for_user(
        self,
        project_id: int,
        user_id: str,
        *,
        name: str | None = None,
        description: str | None = None,
    ) -> FactoryV2Project | None:
        values: dict[str, object] = {}
        if name is not None:
            values["name"] = name
        if description is not None:
            values["description"] = description
        if not values:
            return self.get_for_user(project_id, user_id)
        values["updated_at"] = _now_iso()
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(ProjectRow)
                .where(ProjectRow.id == project_id, ProjectRow.user_id == user_id)
                .values(**values)
            )
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS).where(
                    ProjectRow.id == project_id, ProjectRow.user_id == user_id
                )
            ).first()
            s.commit()
            return _row_to_project(row) if row else None

    def delete_for_user(self, project_id: int, user_id: str) -> bool:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(ProjectRow).where(ProjectRow.id == project_id, ProjectRow.user_id == user_id)
            )
            s.commit()
            return db.rowcount(result) > 0

    # ── Sessions ────────────────────────────────────────────────────────────

    def list_sessions(self, project_id: int) -> list[FactoryV2Session]:
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_SESSION_COLUMNS)
                .where(SessionRow.project_id == project_id)
                .order_by(SessionRow.created_at.asc())
            ).all()
            return [_row_to_session(r) for r in rows]

    def add_session(
        self,
        project_id: int,
        session_id: str,
        session_type: str,
        label: str,
        solution_id: str,
        biz_role_id: str,
    ) -> FactoryV2Session:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.insert(SessionRow).values(
                    project_id=project_id,
                    session_id=session_id,
                    session_type=session_type,
                    label=label,
                    solution_id=solution_id,
                    biz_role_id=biz_role_id,
                    created_at=now,
                )
            )
            row_id = int(db.inserted_pk(result)[0])
            row = s.execute(sa.select(*_SESSION_COLUMNS).where(SessionRow.id == row_id)).first()
            s.commit()
            assert row is not None
            return _row_to_session(row)

    def remove_session(self, project_id: int, session_id: str) -> bool:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(SessionRow).where(
                    SessionRow.project_id == project_id, SessionRow.session_id == session_id
                )
            )
            s.commit()
            return db.rowcount(result) > 0

    # ── Agent Configs ──────────────────────────────────────────────────────

    def seed_default_agents(self, project_id: int, s: Session) -> list[FactoryV2AgentConfig]:
        """在给定事务内种入默认 agent 配置。调用方负责 commit。"""
        now = _now_iso()
        configs: list[FactoryV2AgentConfig] = []
        for agent_key, alias, solution_id, biz_role_id, sort_order in _DEFAULT_AGENTS:
            stmt = (
                db.dialect_insert(s)(AgentConfigRow)
                .values(
                    project_id=project_id,
                    agent_key=agent_key,
                    alias=alias,
                    solution_id=solution_id,
                    biz_role_id=biz_role_id,
                    sort_order=sort_order,
                    created_at=now,
                    updated_at=now,
                )
                .on_conflict_do_nothing(index_elements=["project_id", "agent_key"])
                .returning(*_AGENT_CONFIG_COLUMNS)
            )
            row = s.execute(stmt).first()
            if row is not None:
                configs.append(_row_to_agent_config(row))
        return configs

    def list_agent_configs(self, project_id: int) -> list[FactoryV2AgentConfig]:
        # 读路径带懒种子写副作用（老项目补种默认 agent），保留锁 + 可写事务。
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_AGENT_CONFIG_COLUMNS)
                .where(AgentConfigRow.project_id == project_id)
                .order_by(AgentConfigRow.sort_order.asc(), AgentConfigRow.id.asc())
            ).all()
            if rows:
                return [_row_to_agent_config(r) for r in rows]
            configs = self.seed_default_agents(project_id, s)
            s.commit()
            return configs

    def add_agent_config(
        self,
        project_id: int,
        agent_key: str,
        alias: str,
        solution_id: str = "",
        biz_role_id: str = "",
        sort_order: int = 0,
    ) -> FactoryV2AgentConfig:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.insert(AgentConfigRow).values(
                    project_id=project_id,
                    agent_key=agent_key,
                    alias=alias,
                    solution_id=solution_id,
                    biz_role_id=biz_role_id,
                    sort_order=sort_order,
                    created_at=now,
                    updated_at=now,
                )
            )
            row_id = int(db.inserted_pk(result)[0])
            row = s.execute(
                sa.select(*_AGENT_CONFIG_COLUMNS).where(AgentConfigRow.id == row_id)
            ).first()
            s.commit()
            assert row is not None
            return _row_to_agent_config(row)

    def update_agent_config(
        self,
        config_id: int,
        project_id: int,
        *,
        alias: str | None = None,
        agent_key: str | None = None,
        solution_id: str | None = None,
        biz_role_id: str | None = None,
        sort_order: int | None = None,
    ) -> FactoryV2AgentConfig | None:
        values: dict[str, object] = {}
        if alias is not None:
            values["alias"] = alias
        if agent_key is not None:
            values["agent_key"] = agent_key
        if solution_id is not None:
            values["solution_id"] = solution_id
        if biz_role_id is not None:
            values["biz_role_id"] = biz_role_id
        if sort_order is not None:
            values["sort_order"] = sort_order
        if not values:
            return self.get_agent_config(config_id, project_id)
        values["updated_at"] = _now_iso()
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(AgentConfigRow)
                .where(AgentConfigRow.id == config_id, AgentConfigRow.project_id == project_id)
                .values(**values)
            )
            row = s.execute(
                sa.select(*_AGENT_CONFIG_COLUMNS).where(
                    AgentConfigRow.id == config_id, AgentConfigRow.project_id == project_id
                )
            ).first()
            s.commit()
            return _row_to_agent_config(row) if row else None

    def get_agent_config(self, config_id: int, project_id: int) -> FactoryV2AgentConfig | None:
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_AGENT_CONFIG_COLUMNS).where(
                    AgentConfigRow.id == config_id, AgentConfigRow.project_id == project_id
                )
            ).first()
            return _row_to_agent_config(row) if row else None

    def delete_agent_config(self, config_id: int, project_id: int) -> bool:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(AgentConfigRow).where(
                    AgentConfigRow.id == config_id, AgentConfigRow.project_id == project_id
                )
            )
            s.commit()
            return db.rowcount(result) > 0

    # ── Board Tasks ────────────────────────────────────────────────────────

    def list_tasks(self, project_id: int) -> list[FactoryV2Task]:
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_TASK_COLUMNS)
                .where(TaskRow.project_id == project_id)
                .order_by(TaskRow.created_at.asc(), TaskRow.id.asc())
            ).all()
            return [_row_to_task(r) for r in rows]

    def create_task(
        self,
        project_id: int,
        *,
        title: str,
        description: str = "",
        status: str,
        assignee_type: str,
        assignee_name: str,
        agent_config_id: int | None = None,
        session_id: str | None = None,
        solution_id: str | None = None,
        biz_role_id: str | None = None,
    ) -> FactoryV2Task:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.insert(TaskRow).values(
                    project_id=project_id,
                    title=title,
                    description=description,
                    status=status,
                    assignee_type=assignee_type,
                    assignee_name=assignee_name,
                    agent_config_id=agent_config_id,
                    session_id=session_id,
                    solution_id=solution_id,
                    biz_role_id=biz_role_id,
                    created_at=now,
                    updated_at=now,
                )
            )
            row_id = int(db.inserted_pk(result)[0])
            row = s.execute(sa.select(*_TASK_COLUMNS).where(TaskRow.id == row_id)).first()
            s.commit()
            assert row is not None
            return _row_to_task(row)

    def update_task(
        self,
        task_id: int,
        project_id: int,
        *,
        title: str | object = _UNSET,
        description: str | object = _UNSET,
        status: str | object = _UNSET,
        assignee_type: str | object = _UNSET,
        assignee_name: str | object = _UNSET,
        agent_config_id: int | None | object = _UNSET,
        session_id: str | None | object = _UNSET,
        solution_id: str | None | object = _UNSET,
        biz_role_id: str | None | object = _UNSET,
    ) -> FactoryV2Task | None:
        values: dict[str, object] = {}
        for field, value in (
            ("title", title),
            ("description", description),
            ("status", status),
            ("assignee_type", assignee_type),
            ("assignee_name", assignee_name),
            ("agent_config_id", agent_config_id),
            ("session_id", session_id),
            ("solution_id", solution_id),
            ("biz_role_id", biz_role_id),
        ):
            if value is _UNSET:
                continue
            values[field] = value
        if not values:
            return self.get_task(task_id, project_id)
        values["updated_at"] = _now_iso()
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(TaskRow)
                .where(TaskRow.id == task_id, TaskRow.project_id == project_id)
                .values(**values)
            )
            row = s.execute(
                sa.select(*_TASK_COLUMNS).where(TaskRow.id == task_id, TaskRow.project_id == project_id)
            ).first()
            s.commit()
            return _row_to_task(row) if row else None

    def get_task(self, task_id: int, project_id: int) -> FactoryV2Task | None:
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_TASK_COLUMNS).where(TaskRow.id == task_id, TaskRow.project_id == project_id)
            ).first()
            return _row_to_task(row) if row else None
