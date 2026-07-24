"""Agent board project store — SQLAlchemy ORM, dual SQLite/PG."""

from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from .. import db
from ..db_models import AgentBoardAgentConfig as AgentBoardAgentConfigRow
from ..db_models import AgentBoardProject as AgentBoardProjectRow
from ..db_models import AgentBoardProjectRuntime as AgentBoardProjectRuntimeRow
from ..db_models import AgentBoardSession as AgentBoardSessionRow
from ..db_models import AgentBoardTask as AgentBoardTaskRow
from ..db_models import AgentBoardTaskEvent as AgentBoardTaskEventRow
from ..db_models import Base
from ..db_models import SessionRuntimeRow
from .models import (
    AgentBoardAgentConfig,
    AgentBoardProject,
    AgentBoardProjectRuntime,
    AgentBoardSession,
    AgentBoardTask,
    AgentBoardTaskEvent,
    AgentBoardTaskStatus,
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _project_workspace_key(
    runtime_type: str,
    daemon_id: str | None,
    workspace_path: str,
) -> str:
    scope = f"daemon:{daemon_id or ''}" if runtime_type == "daemon" else "sandbox"
    return json.dumps([scope, workspace_path], ensure_ascii=False, separators=(",", ":"))


_PROJECT_COLUMNS = (
    AgentBoardProjectRow.id,
    AgentBoardProjectRow.user_id,
    AgentBoardProjectRow.name,
    AgentBoardProjectRow.description,
    AgentBoardProjectRow.workspace_path,
    AgentBoardProjectRow.create_mode,
    AgentBoardProjectRow.status,
    AgentBoardProjectRow.created_at,
    AgentBoardProjectRow.updated_at,
    AgentBoardProjectRow.is_favorite,
)

_SESSION_COLUMNS = (
    AgentBoardSessionRow.id,
    AgentBoardSessionRow.project_id,
    AgentBoardSessionRow.session_id,
    AgentBoardSessionRow.session_type,
    AgentBoardSessionRow.label,
    AgentBoardSessionRow.solution_id,
    AgentBoardSessionRow.biz_role_id,
    AgentBoardSessionRow.created_at,
)

_AGENT_CONFIG_COLUMNS = (
    AgentBoardAgentConfigRow.id,
    AgentBoardAgentConfigRow.project_id,
    AgentBoardAgentConfigRow.agent_key,
    AgentBoardAgentConfigRow.alias,
    AgentBoardAgentConfigRow.solution_id,
    AgentBoardAgentConfigRow.biz_role_id,
    AgentBoardAgentConfigRow.sort_order,
    AgentBoardAgentConfigRow.created_at,
    AgentBoardAgentConfigRow.updated_at,
)

_TASK_COLUMNS = (
    AgentBoardTaskRow.id,
    AgentBoardTaskRow.project_id,
    AgentBoardTaskRow.title,
    AgentBoardTaskRow.description,
    AgentBoardTaskRow.status,
    AgentBoardTaskRow.assignee_type,
    AgentBoardTaskRow.assignee_name,
    AgentBoardTaskRow.agent_config_id,
    AgentBoardTaskRow.session_id,
    AgentBoardTaskRow.solution_id,
    AgentBoardTaskRow.biz_role_id,
    AgentBoardTaskRow.origin_session_id,
    AgentBoardTaskRow.execution_json,
    AgentBoardTaskRow.created_at,
    AgentBoardTaskRow.updated_at,
)

_TASK_EVENT_COLUMNS = (
    AgentBoardTaskEventRow.id,
    AgentBoardTaskEventRow.project_id,
    AgentBoardTaskEventRow.task_id,
    AgentBoardTaskEventRow.session_id,
    AgentBoardTaskEventRow.source_id,
    AgentBoardTaskEventRow.kind,
    AgentBoardTaskEventRow.description,
    AgentBoardTaskEventRow.err_msg,
    AgentBoardTaskEventRow.actor,
    AgentBoardTaskEventRow.payload_json,
    AgentBoardTaskEventRow.created_at,
)


def _row_to_project(row) -> AgentBoardProject:  # noqa: ANN001
    return AgentBoardProject(
        id=row[0],
        user_id=row[1],
        name=row[2],
        description=row[3],
        workspace_path=row[4],
        create_mode=row[5],
        status=row[6],
        created_at=row[7],
        updated_at=row[8],
        is_favorite=bool(row[9]),
    )


def _row_to_session(row) -> AgentBoardSession:  # noqa: ANN001
    return AgentBoardSession(
        id=row[0],
        project_id=row[1],
        session_id=row[2],
        session_type=row[3],
        label=row[4],
        solution_id=row[5],
        biz_role_id=row[6],
        created_at=row[7],
    )


def _row_to_agent_config(row) -> AgentBoardAgentConfig:  # noqa: ANN001
    return AgentBoardAgentConfig(
        id=row[0],
        project_id=row[1],
        agent_key=row[2],
        alias=row[3],
        solution_id=row[4],
        biz_role_id=row[5],
        sort_order=row[6],
        created_at=row[7],
        updated_at=row[8],
    )


def _row_to_task(row) -> AgentBoardTask:  # noqa: ANN001
    return AgentBoardTask(
        id=row[0],
        project_id=row[1],
        title=row[2],
        description=row[3],
        status=AgentBoardTaskStatus.from_db(row[4]),
        assignee_type=row[5],
        assignee_name=row[6],
        agent_config_id=row[7],
        session_id=row[8],
        solution_id=row[9],
        biz_role_id=row[10],
        origin_session_id=row[11],
        execution_json=row[12] or "{}",
        created_at=row[13],
        updated_at=row[14],
    )


def _row_to_task_event(row) -> AgentBoardTaskEvent:  # noqa: ANN001
    return AgentBoardTaskEvent(
        id=row[0],
        project_id=row[1],
        task_id=row[2],
        session_id=row[3],
        source_id=row[4],
        kind=row[5],
        description=row[6],
        err_msg=row[7],
        actor=row[8],
        payload_json=row[9],
        created_at=row[10],
    )


_DEFAULT_AGENTS = [
    ("default", "默认智能体", "app-dev", "default", 0),
]

_UNSET = object()
_DONE_AUTO_ARCHIVE_AFTER = timedelta(days=2)


def _parse_iso_datetime(value: str) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


class AgentBoardStore:
    """Project store for agent board. Shares the sessions DB (SQLite or PG)."""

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
        self._backfill_project_runtime_bindings()
        self._backfill_project_workspace_keys()

    def _ensure_sqlite_legacy_columns(self) -> None:
        engine = db.get_engine(self._db_path)
        with engine.begin() as conn:
            task_event_columns = {
                row[1]
                for row in conn.exec_driver_sql(
                    "PRAGMA table_info(agent_board_task_event)"
                )
            }
            if "actor" not in task_event_columns:
                conn.exec_driver_sql(
                    "ALTER TABLE agent_board_task_event ADD COLUMN actor TEXT NOT NULL DEFAULT 'agent'"
                )
            conn.exec_driver_sql(
                "UPDATE agent_board_task_event SET actor='user' WHERE kind='user_comment'"
            )

            task_columns = {
                row[1]
                for row in conn.exec_driver_sql("PRAGMA table_info(agent_board_task)")
            }
            if "description" not in task_columns:
                conn.exec_driver_sql(
                    "ALTER TABLE agent_board_task ADD COLUMN description TEXT NOT NULL DEFAULT ''"
                )
            if "origin_session_id" not in task_columns:
                conn.exec_driver_sql(
                    "ALTER TABLE agent_board_task ADD COLUMN origin_session_id TEXT DEFAULT NULL"
                )
            if "execution_json" not in task_columns:
                conn.exec_driver_sql(
                    "ALTER TABLE agent_board_task ADD COLUMN "
                    "execution_json TEXT NOT NULL DEFAULT '{}'"
                )

            project_columns = {
                row[1]
                for row in conn.exec_driver_sql(
                    "PRAGMA table_info(agent_board_project)"
                )
            }
            if (
                "workspace_path" not in project_columns
                and "dir_path" in project_columns
            ):
                conn.exec_driver_sql(
                    "ALTER TABLE agent_board_project RENAME COLUMN dir_path TO workspace_path"
                )
                project_columns.remove("dir_path")
                project_columns.add("workspace_path")
            if "is_favorite" not in project_columns:
                conn.exec_driver_sql(
                    "ALTER TABLE agent_board_project ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0"
                )
            if "workspace_key" not in project_columns:
                conn.exec_driver_sql(
                    "ALTER TABLE agent_board_project "
                    "ADD COLUMN workspace_key TEXT NOT NULL DEFAULT ''"
                )

    def _backfill_project_runtime_bindings(self) -> None:
        """Give existing projects one durable binding, then stop inferring at runtime."""
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            missing_ids = s.execute(
                sa.select(AgentBoardProjectRow.id).where(
                    ~sa.exists().where(
                        AgentBoardProjectRuntimeRow.project_id
                        == AgentBoardProjectRow.id
                    )
                )
            ).scalars().all()
            for project_id in missing_ids:
                linked_runtime = s.execute(
                    sa.select(
                        SessionRuntimeRow.runtime_type,
                        SessionRuntimeRow.daemon_id,
                    )
                    .select_from(AgentBoardSessionRow)
                    .join(
                        SessionRuntimeRow,
                        SessionRuntimeRow.session_id == AgentBoardSessionRow.session_id,
                        isouter=True,
                    )
                    .where(AgentBoardSessionRow.project_id == project_id)
                    .order_by(AgentBoardSessionRow.created_at.asc())
                    .limit(1)
                ).first()
                runtime_type = (
                    str(linked_runtime[0])
                    if linked_runtime is not None and linked_runtime[0]
                    else "sandbox"
                )
                daemon_id = (
                    str(linked_runtime[1])
                    if linked_runtime is not None and linked_runtime[1]
                    else None
                )
                s.execute(
                    db.dialect_insert(s)(AgentBoardProjectRuntimeRow)
                    .values(
                        project_id=project_id,
                        runtime_type=runtime_type,
                        daemon_id=daemon_id,
                        bound_at=now,
                    )
                    .on_conflict_do_nothing(index_elements=["project_id"])
                )
            s.commit()

    def _backfill_project_workspace_keys(self) -> None:
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(
                    AgentBoardProjectRow.id,
                    AgentBoardProjectRow.workspace_path,
                    AgentBoardProjectRuntimeRow.runtime_type,
                    AgentBoardProjectRuntimeRow.daemon_id,
                ).join(
                    AgentBoardProjectRuntimeRow,
                    AgentBoardProjectRuntimeRow.project_id
                    == AgentBoardProjectRow.id,
                )
            ).all()
            for project_id, workspace_path, runtime_type, daemon_id in rows:
                s.execute(
                    sa.update(AgentBoardProjectRow)
                    .where(AgentBoardProjectRow.id == project_id)
                    .values(
                        workspace_key=_project_workspace_key(
                            str(runtime_type),
                            str(daemon_id) if daemon_id else None,
                            str(workspace_path),
                        )
                    )
                )
            s.flush()
            s.execute(
                sa.text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS "
                    "uq_agent_board_project_workspace "
                    "ON agent_board_project (user_id, workspace_key)"
                )
            )
            s.commit()

    def close(self) -> None:
        """兼容旧调用点的 no-op：连接生命周期由共享 engine 注册表管理。"""

    # ── CRUD ────────────────────────────────────────────────────────────────

    def list_for_user(self, user_id: str) -> list[AgentBoardProject]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_PROJECT_COLUMNS)
                .where(AgentBoardProjectRow.user_id == user_id)
                .order_by(AgentBoardProjectRow.created_at.desc())
            ).all()
        return [_row_to_project(r) for r in rows]

    def list_all_projects(self) -> list[AgentBoardProject]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_PROJECT_COLUMNS).order_by(
                    AgentBoardProjectRow.created_at.desc()
                )
            ).all()
        return [_row_to_project(row) for row in rows]

    def list_favorites_for_user(self, user_id: str) -> list[AgentBoardProject]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_PROJECT_COLUMNS)
                .where(
                    AgentBoardProjectRow.user_id == user_id,
                    AgentBoardProjectRow.is_favorite.is_(True),
                )
                .order_by(
                    AgentBoardProjectRow.updated_at.desc(),
                    AgentBoardProjectRow.created_at.desc(),
                )
            ).all()
        return [_row_to_project(r) for r in rows]

    def get(self, project_id: int) -> AgentBoardProject | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS).where(
                    AgentBoardProjectRow.id == project_id
                )
            ).first()
        return _row_to_project(row) if row else None

    def get_for_user(self, project_id: int, user_id: str) -> AgentBoardProject | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS).where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectRow.user_id == user_id,
                )
            ).first()
        return _row_to_project(row) if row else None

    def get_by_session_for_user(
        self, session_id: str, user_id: str
    ) -> AgentBoardProject | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS)
                .select_from(AgentBoardProjectRow)
                .join(
                    AgentBoardSessionRow,
                    AgentBoardSessionRow.project_id == AgentBoardProjectRow.id,
                )
                .where(
                    AgentBoardSessionRow.session_id == session_id,
                    AgentBoardProjectRow.user_id == user_id,
                )
                .order_by(AgentBoardSessionRow.created_at.asc())
                .limit(1)
            ).first()
        return _row_to_project(row) if row else None

    def get_by_session(self, session_id: str) -> AgentBoardProject | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS)
                .select_from(AgentBoardProjectRow)
                .join(
                    AgentBoardSessionRow,
                    AgentBoardSessionRow.project_id == AgentBoardProjectRow.id,
                )
                .where(AgentBoardSessionRow.session_id == session_id)
                .order_by(AgentBoardSessionRow.created_at.asc())
                .limit(1)
            ).first()
        return _row_to_project(row) if row else None

    def create(
        self,
        user_id: str,
        name: str,
        description: str,
        workspace_path: str,
        create_mode: str,
        *,
        runtime_type: str = "sandbox",
        daemon_id: str | None = None,
    ) -> AgentBoardProject:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.insert(AgentBoardProjectRow)
                .values(
                    user_id=user_id,
                    name=name,
                    description=description,
                    workspace_path=workspace_path,
                    workspace_key=_project_workspace_key(
                        runtime_type,
                        daemon_id,
                        workspace_path,
                    ),
                    create_mode=create_mode,
                    status="pending",
                    created_at=now,
                    updated_at=now,
                )
                .returning(AgentBoardProjectRow.id)
            )
            project_id = result.scalar_one()
            s.execute(
                sa.insert(AgentBoardProjectRuntimeRow).values(
                    project_id=project_id,
                    runtime_type=runtime_type,
                    daemon_id=daemon_id,
                    bound_at=now,
                )
            )
            self.seed_default_agents(project_id, s)
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS).where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectRow.user_id == user_id,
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
    ) -> AgentBoardProject | None:
        values: dict[str, str] = {}
        if name is not None:
            values["name"] = name
        if description is not None:
            values["description"] = description
        if not values:
            return self.get_for_user(project_id, user_id)
        values["updated_at"] = _now_iso()
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(AgentBoardProjectRow)
                .where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectRow.user_id == user_id,
                )
                .values(**values)
            )
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS).where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectRow.user_id == user_id,
                )
            ).first()
            s.commit()
        return _row_to_project(row) if row else None

    def get_runtime(self, project_id: int) -> AgentBoardProjectRuntime | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(
                    AgentBoardProjectRuntimeRow.project_id,
                    AgentBoardProjectRuntimeRow.runtime_type,
                    AgentBoardProjectRuntimeRow.daemon_id,
                    AgentBoardProjectRuntimeRow.bound_at,
                ).where(AgentBoardProjectRuntimeRow.project_id == project_id)
            ).first()
        if row is None:
            return None
        return AgentBoardProjectRuntime(
            project_id=int(row[0]),
            runtime_type=str(row[1]),
            daemon_id=str(row[2]) if row[2] is not None else None,
            bound_at=str(row[3]),
        )

    def delete_for_user(self, project_id: int, user_id: str) -> bool:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(AgentBoardProjectRow).where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectRow.user_id == user_id,
                )
            )
            s.commit()
        return db.rowcount(result) > 0

    def set_favorite_for_user(
        self, project_id: int, user_id: str, is_favorite: bool
    ) -> AgentBoardProject | None:
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(AgentBoardProjectRow)
                .where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectRow.user_id == user_id,
                )
                .values(is_favorite=is_favorite)
            )
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS).where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectRow.user_id == user_id,
                )
            ).first()
            s.commit()
        return _row_to_project(row) if row else None

    # ── Sessions ────────────────────────────────────────────────────────────

    def list_sessions(self, project_id: int) -> list[AgentBoardSession]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_SESSION_COLUMNS)
                .where(AgentBoardSessionRow.project_id == project_id)
                .order_by(AgentBoardSessionRow.created_at.asc())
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
    ) -> AgentBoardSession:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.insert(AgentBoardSessionRow)
                .values(
                    project_id=project_id,
                    session_id=session_id,
                    session_type=session_type,
                    label=label,
                    solution_id=solution_id,
                    biz_role_id=biz_role_id,
                    created_at=now,
                )
                .returning(*_SESSION_COLUMNS)
            ).first()
            s.commit()
        assert row is not None
        return _row_to_session(row)

    def remove_session(self, project_id: int, session_id: str) -> bool:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(AgentBoardSessionRow).where(
                    AgentBoardSessionRow.project_id == project_id,
                    AgentBoardSessionRow.session_id == session_id,
                )
            )
            s.commit()
        return db.rowcount(result) > 0

    # ── Agent Configs ──────────────────────────────────────────────────────

    def seed_default_agents(
        self, project_id: int, s: Session
    ) -> list[AgentBoardAgentConfig]:
        now = _now_iso()
        configs: list[AgentBoardAgentConfig] = []
        for agent_key, alias, solution_id, biz_role_id, sort_order in _DEFAULT_AGENTS:
            stmt = (
                db.dialect_insert(s)(AgentBoardAgentConfigRow)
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
        self._upgrade_default_agent_config(project_id, s)
        return configs

    def _upgrade_default_agent_config(self, project_id: int, s: Session) -> None:
        now = _now_iso()
        s.execute(
            sa.update(AgentBoardAgentConfigRow)
            .where(
                AgentBoardAgentConfigRow.project_id == project_id,
                AgentBoardAgentConfigRow.agent_key == "default",
                sa.or_(
                    AgentBoardAgentConfigRow.solution_id.is_(None),
                    AgentBoardAgentConfigRow.solution_id == "",
                ),
                sa.or_(
                    AgentBoardAgentConfigRow.biz_role_id.is_(None),
                    AgentBoardAgentConfigRow.biz_role_id == "",
                ),
            )
            .values(solution_id="app-dev", biz_role_id="default", updated_at=now)
        )

    def list_agent_configs(self, project_id: int) -> list[AgentBoardAgentConfig]:
        # 带懒种子写副作用的"读"方法：按写方法对待（保留锁 + 可写事务）。
        with self._lock, self._sessionmaker() as s:
            self._upgrade_default_agent_config(project_id, s)
            rows = s.execute(
                sa.select(*_AGENT_CONFIG_COLUMNS)
                .where(AgentBoardAgentConfigRow.project_id == project_id)
                .order_by(
                    AgentBoardAgentConfigRow.sort_order.asc(),
                    AgentBoardAgentConfigRow.id.asc(),
                )
            ).all()
            if rows:
                s.commit()
                return [_row_to_agent_config(r) for r in rows]
            # Lazy seed for existing projects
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
    ) -> AgentBoardAgentConfig:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.insert(AgentBoardAgentConfigRow)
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
                .returning(*_AGENT_CONFIG_COLUMNS)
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
    ) -> AgentBoardAgentConfig | None:
        values: dict[str, str | int] = {}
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
                sa.update(AgentBoardAgentConfigRow)
                .where(
                    AgentBoardAgentConfigRow.id == config_id,
                    AgentBoardAgentConfigRow.project_id == project_id,
                )
                .values(**values)
            )
            row = s.execute(
                sa.select(*_AGENT_CONFIG_COLUMNS).where(
                    AgentBoardAgentConfigRow.id == config_id,
                    AgentBoardAgentConfigRow.project_id == project_id,
                )
            ).first()
            s.commit()
        return _row_to_agent_config(row) if row else None

    def get_agent_config(
        self, config_id: int, project_id: int
    ) -> AgentBoardAgentConfig | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_AGENT_CONFIG_COLUMNS).where(
                    AgentBoardAgentConfigRow.id == config_id,
                    AgentBoardAgentConfigRow.project_id == project_id,
                )
            ).first()
        return _row_to_agent_config(row) if row else None

    def delete_agent_config(self, config_id: int, project_id: int) -> bool:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(AgentBoardAgentConfigRow).where(
                    AgentBoardAgentConfigRow.id == config_id,
                    AgentBoardAgentConfigRow.project_id == project_id,
                )
            )
            s.commit()
        return db.rowcount(result) > 0

    # ── Board Tasks ────────────────────────────────────────────────────────

    def _archive_stale_done_tasks(self, project_id: int, s: Session) -> None:
        now = datetime.now(timezone.utc)
        threshold = now - _DONE_AUTO_ARCHIVE_AFTER
        rows = s.execute(
            sa.select(AgentBoardTaskRow.id, AgentBoardTaskRow.updated_at).where(
                AgentBoardTaskRow.project_id == project_id,
                AgentBoardTaskRow.status == AgentBoardTaskStatus.DONE,
            )
        ).all()
        stale_ids = [
            row[0]
            for row in rows
            if (updated_at := _parse_iso_datetime(str(row[1]))) is not None
            and updated_at <= threshold
        ]
        if not stale_ids:
            return
        archive_time = now.isoformat()
        s.execute(
            sa.update(AgentBoardTaskRow)
            .where(
                AgentBoardTaskRow.project_id == project_id,
                AgentBoardTaskRow.id.in_(stale_ids),
            )
            .values(status=AgentBoardTaskStatus.ARCHIVE, updated_at=archive_time)
        )

    def list_tasks(self, project_id: int) -> list[AgentBoardTask]:
        # _archive_stale_done_tasks 是隐式写副作用：按写方法对待（保留锁 + 可写事务）。
        with self._lock, self._sessionmaker() as s:
            self._archive_stale_done_tasks(project_id, s)
            rows = s.execute(
                sa.select(*_TASK_COLUMNS)
                .where(AgentBoardTaskRow.project_id == project_id)
                .order_by(
                    AgentBoardTaskRow.created_at.asc(), AgentBoardTaskRow.id.asc()
                )
            ).all()
            s.commit()
        return [_row_to_task(r) for r in rows]

    def create_task(
        self,
        project_id: int,
        *,
        title: str,
        description: str = "",
        status: AgentBoardTaskStatus,
        assignee_type: str,
        assignee_name: str,
        agent_config_id: int | None = None,
        session_id: str | None = None,
        solution_id: str | None = None,
        biz_role_id: str | None = None,
        origin_session_id: str | None = None,
        execution_json: str = "{}",
    ) -> AgentBoardTask:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.insert(AgentBoardTaskRow)
                .values(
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
                    origin_session_id=origin_session_id,
                    execution_json=execution_json,
                    created_at=now,
                    updated_at=now,
                )
                .returning(*_TASK_COLUMNS)
            ).first()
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
        status: AgentBoardTaskStatus | object = _UNSET,
        assignee_type: str | object = _UNSET,
        assignee_name: str | object = _UNSET,
        agent_config_id: int | None | object = _UNSET,
        session_id: str | None | object = _UNSET,
        solution_id: str | None | object = _UNSET,
        biz_role_id: str | None | object = _UNSET,
        origin_session_id: str | None | object = _UNSET,
        execution_json: str | object = _UNSET,
    ) -> AgentBoardTask | None:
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
            ("origin_session_id", origin_session_id),
            ("execution_json", execution_json),
        ):
            if value is _UNSET:
                continue
            values[field] = value
        if not values:
            return self.get_task(task_id, project_id)
        values["updated_at"] = _now_iso()
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(AgentBoardTaskRow)
                .where(
                    AgentBoardTaskRow.id == task_id,
                    AgentBoardTaskRow.project_id == project_id,
                )
                .values(**values)
            )
            row = s.execute(
                sa.select(*_TASK_COLUMNS).where(
                    AgentBoardTaskRow.id == task_id,
                    AgentBoardTaskRow.project_id == project_id,
                )
            ).first()
            s.commit()
        return _row_to_task(row) if row else None

    def get_task(self, task_id: int, project_id: int) -> AgentBoardTask | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_TASK_COLUMNS).where(
                    AgentBoardTaskRow.id == task_id,
                    AgentBoardTaskRow.project_id == project_id,
                )
            ).first()
        return _row_to_task(row) if row else None

    def get_task_by_session(self, session_id: str) -> AgentBoardTask | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_TASK_COLUMNS)
                .where(AgentBoardTaskRow.session_id == session_id)
                .order_by(AgentBoardTaskRow.id.desc())
                .limit(1)
            ).first()
        return _row_to_task(row) if row else None

    def delete_task(self, task_id: int, project_id: int) -> bool:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(AgentBoardTaskRow).where(
                    AgentBoardTaskRow.id == task_id,
                    AgentBoardTaskRow.project_id == project_id,
                )
            )
            s.commit()
        return db.rowcount(result) > 0

    # ── Task Events ─────────────────────────────────────────────────────────

    def add_task_event(
        self,
        *,
        project_id: int,
        task_id: int,
        session_id: str,
        source_id: str,
        kind: str,
        description: str,
        err_msg: str = "",
        payload_json: str = "",
        actor: str | None = None,
        created_at: str | None = None,
    ) -> AgentBoardTaskEvent | None:
        timestamp = created_at or _now_iso()
        event_actor = actor or ("user" if kind == "user_comment" else "agent")
        with self._lock, self._sessionmaker() as s:
            stmt = db.dialect_insert(s)(AgentBoardTaskEventRow).values(
                project_id=project_id,
                task_id=task_id,
                session_id=session_id,
                source_id=source_id,
                kind=kind,
                description=description,
                err_msg=err_msg,
                actor=event_actor,
                payload_json=payload_json,
                created_at=timestamp,
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["task_id", "session_id", "source_id"],
                set_={
                    "kind": stmt.excluded.kind,
                    "description": stmt.excluded.description,
                    "err_msg": stmt.excluded.err_msg,
                    "actor": stmt.excluded.actor,
                    "payload_json": stmt.excluded.payload_json,
                    "created_at": stmt.excluded.created_at,
                },
            ).returning(*_TASK_EVENT_COLUMNS)
            row = s.execute(stmt).first()
            s.commit()
        return _row_to_task_event(row) if row else None

    def list_all_task_events(self, project_id: int) -> list[AgentBoardTaskEvent]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_TASK_EVENT_COLUMNS)
                .where(AgentBoardTaskEventRow.project_id == project_id)
                .order_by(
                    AgentBoardTaskEventRow.created_at.asc(),
                    AgentBoardTaskEventRow.id.asc(),
                )
            ).all()
        return [_row_to_task_event(row) for row in rows]

    def list_task_events(
        self, project_id: int, task_id: int
    ) -> list[AgentBoardTaskEvent]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_TASK_EVENT_COLUMNS)
                .where(
                    AgentBoardTaskEventRow.project_id == project_id,
                    AgentBoardTaskEventRow.task_id == task_id,
                )
                .order_by(
                    AgentBoardTaskEventRow.created_at.asc(),
                    AgentBoardTaskEventRow.id.asc(),
                )
            ).all()
        return [_row_to_task_event(row) for row in rows]
