"""SQLite-backed store for software factory v2 projects."""

from __future__ import annotations

import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator

from .models import FactoryV2AgentConfig, FactoryV2Project, FactoryV2Session, FactoryV2Task
from .schema import ensure_v2_schema


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _row_to_project(row: sqlite3.Row) -> FactoryV2Project:
    return FactoryV2Project(
        id=row["id"],
        user_id=row["user_id"],
        name=row["name"],
        description=row["description"],
        dir_path=row["dir_path"],
        create_mode=row["create_mode"],
        gitea_repo=row["gitea_repo"],
        status=row["status"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


def _row_to_agent_config(row: sqlite3.Row) -> FactoryV2AgentConfig:
    return FactoryV2AgentConfig(
        id=row["id"],
        project_id=row["project_id"],
        agent_key=row["agent_key"],
        alias=row["alias"],
        solution_id=row["solution_id"],
        biz_role_id=row["biz_role_id"],
        sort_order=row["sort_order"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


def _row_to_task(row: sqlite3.Row) -> FactoryV2Task:
    return FactoryV2Task(
        id=row["id"],
        project_id=row["project_id"],
        title=row["title"],
        description=row["description"],
        status=row["status"],
        assignee_type=row["assignee_type"],
        assignee_name=row["assignee_name"],
        agent_config_id=row["agent_config_id"],
        session_id=row["session_id"],
        solution_id=row["solution_id"],
        biz_role_id=row["biz_role_id"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


_DEFAULT_AGENTS = [
    ("bladeai", "BladeAI", "", "", 0),
    ("requirements", "需求分析智能体", "software_factory", "sf_prd", 1),
    ("ui_design", "UI设计智能体", "software_factory", "sf_ui_design", 2),
    ("coding", "代码开发智能体", "vibe-coding-v2", "", 3),
]

_DEFAULT_TASKS = [
    ("合同状态枚举", "unassigned", "user", "架构师"),
    ("筛选器交互", "not_started", "agent", "需求分析智能体"),
    ("列表查询改造", "in_progress", "user", "后端"),
    ("逾期项目标记", "in_progress", "user", "前端"),
    ("回归测试", "in_review", "user", "测试"),
    ("项目索引", "done", "agent", "代码开发智能体"),
]

_UNSET = object()


def _row_to_session(row: sqlite3.Row) -> FactoryV2Session:
    return FactoryV2Session(
        id=row["id"],
        project_id=row["project_id"],
        session_id=row["session_id"],
        session_type=row["session_type"],
        label=row["label"],
        solution_id=row["solution_id"],
        biz_role_id=row["biz_role_id"],
        created_at=row["created_at"],
    )


class FactoryV2Store:
    """SQLite-backed project store for factory v2."""

    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
        self._db_path = db_path
        self._external_conn = conn
        self._lock = threading.RLock()
        with self._connection() as c:
            ensure_v2_schema(c)

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:
        if self._external_conn is not None:
            yield self._external_conn
            return
        conn = sqlite3.connect(str(self._db_path), check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    # ── CRUD ────────────────────────────────────────────────────────────────

    def list_for_user(self, user_id: str) -> list[FactoryV2Project]:
        with self._lock, self._connection() as conn:
            rows = conn.execute(
                "SELECT * FROM software_factory_v2_project WHERE user_id = ? ORDER BY created_at DESC",
                (user_id,),
            ).fetchall()
            return [_row_to_project(r) for r in rows]

    def get_for_user(self, project_id: int, user_id: str) -> FactoryV2Project | None:
        with self._lock, self._connection() as conn:
            row = conn.execute(
                "SELECT * FROM software_factory_v2_project WHERE id = ? AND user_id = ?",
                (project_id, user_id),
            ).fetchone()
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
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                """
                INSERT INTO software_factory_v2_project
                    (user_id, name, description, dir_path, create_mode, gitea_repo, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
                """,
                (user_id, name, description, dir_path, create_mode, gitea_repo, now, now),
            )
            project_id = cur.lastrowid
            assert project_id is not None
            self.seed_default_agents(project_id, conn)
            row = conn.execute(
                "SELECT * FROM software_factory_v2_project WHERE id = ? AND user_id = ?",
                (project_id, user_id),
            ).fetchone()
            return _row_to_project(row)  # type: ignore[arg-type]

    def update_for_user(
        self,
        project_id: int,
        user_id: str,
        *,
        name: str | None = None,
        description: str | None = None,
    ) -> FactoryV2Project | None:
        sets: list[str] = []
        params: list[str | int] = []
        if name is not None:
            sets.append("name = ?")
            params.append(name)
        if description is not None:
            sets.append("description = ?")
            params.append(description)
        if not sets:
            return self.get_for_user(project_id, user_id)
        sets.append("updated_at = ?")
        params.append(_now_iso())
        params.extend([project_id, user_id])
        with self._lock, self._connection() as conn:
            conn.execute(
                f"UPDATE software_factory_v2_project SET {', '.join(sets)} WHERE id = ? AND user_id = ?",
                params,
            )
            row = conn.execute(
                "SELECT * FROM software_factory_v2_project WHERE id = ? AND user_id = ?",
                (project_id, user_id),
            ).fetchone()
            return _row_to_project(row) if row else None

    def delete_for_user(self, project_id: int, user_id: str) -> bool:
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                "DELETE FROM software_factory_v2_project WHERE id = ? AND user_id = ?",
                (project_id, user_id),
            )
            return cur.rowcount > 0

    # ── Sessions ────────────────────────────────────────────────────────────

    def list_sessions(self, project_id: int) -> list[FactoryV2Session]:
        with self._lock, self._connection() as conn:
            rows = conn.execute(
                "SELECT * FROM software_factory_v2_session WHERE project_id = ? ORDER BY created_at ASC",
                (project_id,),
            ).fetchall()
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
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                """
                INSERT INTO software_factory_v2_session
                    (project_id, session_id, session_type, label, solution_id, biz_role_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (project_id, session_id, session_type, label, solution_id, biz_role_id, now),
            )
            row = conn.execute(
                "SELECT * FROM software_factory_v2_session WHERE id = ?",
                (cur.lastrowid,),
            ).fetchone()
            return _row_to_session(row)  # type: ignore[arg-type]

    def remove_session(self, project_id: int, session_id: str) -> bool:
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                "DELETE FROM software_factory_v2_session WHERE project_id = ? AND session_id = ?",
                (project_id, session_id),
            )
            return cur.rowcount > 0

    # ── Agent Configs ──────────────────────────────────────────────────────

    def seed_default_agents(self, project_id: int, conn: sqlite3.Connection) -> list[FactoryV2AgentConfig]:
        now = _now_iso()
        configs: list[FactoryV2AgentConfig] = []
        for agent_key, alias, solution_id, biz_role_id, sort_order in _DEFAULT_AGENTS:
            cur = conn.execute(
                """
                INSERT OR IGNORE INTO software_factory_v2_agent_config
                    (project_id, agent_key, alias, solution_id, biz_role_id, sort_order, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (project_id, agent_key, alias, solution_id, biz_role_id, sort_order, now, now),
            )
            if cur.lastrowid:
                row = conn.execute(
                    "SELECT * FROM software_factory_v2_agent_config WHERE id = ?",
                    (cur.lastrowid,),
                ).fetchone()
                if row:
                    configs.append(_row_to_agent_config(row))
        return configs

    def list_agent_configs(self, project_id: int) -> list[FactoryV2AgentConfig]:
        with self._lock, self._connection() as conn:
            rows = conn.execute(
                "SELECT * FROM software_factory_v2_agent_config WHERE project_id = ? ORDER BY sort_order ASC, id ASC",
                (project_id,),
            ).fetchall()
            if rows:
                return [_row_to_agent_config(r) for r in rows]
            # Lazy seed for existing projects
            return self.seed_default_agents(project_id, conn)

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
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                """
                INSERT INTO software_factory_v2_agent_config
                    (project_id, agent_key, alias, solution_id, biz_role_id, sort_order, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (project_id, agent_key, alias, solution_id, biz_role_id, sort_order, now, now),
            )
            row = conn.execute(
                "SELECT * FROM software_factory_v2_agent_config WHERE id = ?",
                (cur.lastrowid,),
            ).fetchone()
            return _row_to_agent_config(row)  # type: ignore[arg-type]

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
        sets: list[str] = []
        params: list[str | int] = []
        if alias is not None:
            sets.append("alias = ?")
            params.append(alias)
        if agent_key is not None:
            sets.append("agent_key = ?")
            params.append(agent_key)
        if solution_id is not None:
            sets.append("solution_id = ?")
            params.append(solution_id)
        if biz_role_id is not None:
            sets.append("biz_role_id = ?")
            params.append(biz_role_id)
        if sort_order is not None:
            sets.append("sort_order = ?")
            params.append(sort_order)
        if not sets:
            return self.get_agent_config(config_id, project_id)
        sets.append("updated_at = ?")
        params.append(_now_iso())
        params.extend([config_id, project_id])
        with self._lock, self._connection() as conn:
            conn.execute(
                f"UPDATE software_factory_v2_agent_config SET {', '.join(sets)} WHERE id = ? AND project_id = ?",
                params,
            )
            row = conn.execute(
                "SELECT * FROM software_factory_v2_agent_config WHERE id = ? AND project_id = ?",
                (config_id, project_id),
            ).fetchone()
            return _row_to_agent_config(row) if row else None

    def get_agent_config(self, config_id: int, project_id: int) -> FactoryV2AgentConfig | None:
        with self._lock, self._connection() as conn:
            row = conn.execute(
                "SELECT * FROM software_factory_v2_agent_config WHERE id = ? AND project_id = ?",
                (config_id, project_id),
            ).fetchone()
            return _row_to_agent_config(row) if row else None

    def delete_agent_config(self, config_id: int, project_id: int) -> bool:
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                "DELETE FROM software_factory_v2_agent_config WHERE id = ? AND project_id = ?",
                (config_id, project_id),
            )
            return cur.rowcount > 0

    # ── Board Tasks ────────────────────────────────────────────────────────

    def seed_default_tasks(self, project_id: int, conn: sqlite3.Connection) -> list[FactoryV2Task]:
        now = _now_iso()
        configs = self.list_agent_configs(project_id)
        agent_config_by_alias = {item.alias: item for item in configs}
        created: list[FactoryV2Task] = []
        for title, status, assignee_type, assignee_name in _DEFAULT_TASKS:
            config = agent_config_by_alias.get(assignee_name) if assignee_type == "agent" else None
            cur = conn.execute(
                """
                INSERT INTO software_factory_v2_task
                    (project_id, title, status, assignee_type, assignee_name, agent_config_id, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    project_id,
                    title,
                    status,
                    assignee_type,
                    assignee_name,
                    config.id if config else None,
                    now,
                    now,
                ),
            )
            row = conn.execute("SELECT * FROM software_factory_v2_task WHERE id = ?", (cur.lastrowid,)).fetchone()
            if row:
                created.append(_row_to_task(row))
        return created

    def list_tasks(self, project_id: int) -> list[FactoryV2Task]:
        with self._lock, self._connection() as conn:
            rows = conn.execute(
                "SELECT * FROM software_factory_v2_task WHERE project_id = ? ORDER BY created_at ASC, id ASC",
                (project_id,),
            ).fetchall()
            if rows:
                return [_row_to_task(r) for r in rows]
            return self.seed_default_tasks(project_id, conn)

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
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                """
                INSERT INTO software_factory_v2_task
                    (project_id, title, description, status, assignee_type, assignee_name, agent_config_id, session_id, solution_id, biz_role_id, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    project_id,
                    title,
                    description,
                    status,
                    assignee_type,
                    assignee_name,
                    agent_config_id,
                    session_id,
                    solution_id,
                    biz_role_id,
                    now,
                    now,
                ),
            )
            row = conn.execute("SELECT * FROM software_factory_v2_task WHERE id = ?", (cur.lastrowid,)).fetchone()
            return _row_to_task(row)  # type: ignore[arg-type]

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
        sets: list[str] = []
        params: list[object] = []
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
            sets.append(f"{field} = ?")
            params.append(value)
        if not sets:
            return self.get_task(task_id, project_id)
        sets.append("updated_at = ?")
        params.append(_now_iso())
        params.extend([task_id, project_id])
        with self._lock, self._connection() as conn:
            conn.execute(
                f"UPDATE software_factory_v2_task SET {', '.join(sets)} WHERE id = ? AND project_id = ?",
                params,
            )
            row = conn.execute(
                "SELECT * FROM software_factory_v2_task WHERE id = ? AND project_id = ?",
                (task_id, project_id),
            ).fetchone()
            return _row_to_task(row) if row else None

    def get_task(self, task_id: int, project_id: int) -> FactoryV2Task | None:
        with self._lock, self._connection() as conn:
            row = conn.execute(
                "SELECT * FROM software_factory_v2_task WHERE id = ? AND project_id = ?",
                (task_id, project_id),
            ).fetchone()
            return _row_to_task(row) if row else None
