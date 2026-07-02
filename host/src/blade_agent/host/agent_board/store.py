"""SQLite-backed store for agent board projects."""

from __future__ import annotations

import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Iterator

from blade_agent.host.sqlite_utils import connect_sqlite

from .models import (
    AgentBoardAgentConfig,
    AgentBoardProject,
    AgentBoardSession,
    AgentBoardTask,
    AgentBoardTaskEvent,
    AgentBoardTaskStatus,
)
from .schema import (
    AGENT_CONFIG_TABLE,
    PROJECT_TABLE,
    SESSION_TABLE,
    TASK_EVENT_TABLE,
    TASK_TABLE,
    ensure_agent_board_schema,
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _row_to_project(row: sqlite3.Row) -> AgentBoardProject:
    return AgentBoardProject(
        id=row["id"],
        user_id=row["user_id"],
        name=row["name"],
        description=row["description"],
        dir_path=row["dir_path"],
        create_mode=row["create_mode"],
        gitea_repo=row["gitea_repo"],
        gitea_host=row["gitea_host"],
        gitea_pat=row["gitea_pat"],
        status=row["status"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


def _row_to_agent_config(row: sqlite3.Row) -> AgentBoardAgentConfig:
    return AgentBoardAgentConfig(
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


def _row_to_task(row: sqlite3.Row) -> AgentBoardTask:
    keys = row.keys() if hasattr(row, "keys") else []
    return AgentBoardTask(
        id=row["id"],
        project_id=row["project_id"],
        title=row["title"],
        description=row["description"],
        status=AgentBoardTaskStatus.from_db(row["status"]),
        assignee_type=row["assignee_type"],
        assignee_name=row["assignee_name"],
        agent_config_id=row["agent_config_id"],
        session_id=row["session_id"],
        solution_id=row["solution_id"],
        biz_role_id=row["biz_role_id"],
        origin_session_id=row["origin_session_id"] if "origin_session_id" in keys else None,
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


_DEFAULT_AGENTS = [
    ("default", "默认智能体", "app-dev", "default", 0),
]

_UNSET = object()
_DONE_AUTO_ARCHIVE_AFTER = timedelta(days=2)


def _row_to_session(row: sqlite3.Row) -> AgentBoardSession:
    return AgentBoardSession(
        id=row["id"],
        project_id=row["project_id"],
        session_id=row["session_id"],
        session_type=row["session_type"],
        label=row["label"],
        solution_id=row["solution_id"],
        biz_role_id=row["biz_role_id"],
        created_at=row["created_at"],
    )


def _row_to_task_event(row: sqlite3.Row) -> AgentBoardTaskEvent:
    return AgentBoardTaskEvent(
        id=row["id"],
        project_id=row["project_id"],
        task_id=row["task_id"],
        session_id=row["session_id"],
        source_id=row["source_id"],
        kind=row["kind"],
        description=row["description"],
        err_msg=row["err_msg"],
        actor=row["actor"],
        payload_json=row["payload_json"],
        created_at=row["created_at"],
    )


def _parse_iso_datetime(value: str) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


class AgentBoardStore:
    """SQLite-backed project store for agent board."""

    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
        self._db_path = db_path
        self._external_conn = conn
        self._owned_conn: sqlite3.Connection | None = None
        self._lock = threading.RLock()
        with self._connection() as c:
            ensure_agent_board_schema(c)

    def _owned_connection(self) -> sqlite3.Connection:
        """Lazily open and cache a single connection for this store.

        Every CRUD method serializes access under ``self._lock``, so one
        long-lived connection is reused instead of opening and closing a fresh
        one (and re-applying pragmas) on every call.
        """
        if self._owned_conn is None:
            self._owned_conn = connect_sqlite(
                self._db_path,
                row_factory=sqlite3.Row,
                pragmas=("PRAGMA journal_mode=WAL", "PRAGMA foreign_keys=ON"),
            )
        return self._owned_conn

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:
        if self._external_conn is not None:
            yield self._external_conn
            return
        conn = self._owned_connection()
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise

    def close(self) -> None:
        """Close the cached connection if this store owns one.

        Only the store's own connection is closed; an externally injected
        connection is left to its owner. Safe to call multiple times. Useful in
        tests/teardown or wherever the SQLite file handle must be released
        promptly.
        """
        with self._lock:
            if self._owned_conn is not None:
                self._owned_conn.close()
                self._owned_conn = None

    # ── CRUD ────────────────────────────────────────────────────────────────

    def list_for_user(self, user_id: str) -> list[AgentBoardProject]:
        with self._lock, self._connection() as conn:
            rows = conn.execute(
                f"SELECT * FROM {PROJECT_TABLE} WHERE user_id = ? ORDER BY created_at DESC",
                (user_id,),
            ).fetchall()
            return [_row_to_project(r) for r in rows]

    def get(self, project_id: int) -> AgentBoardProject | None:
        with self._lock, self._connection() as conn:
            row = conn.execute(
                f"SELECT * FROM {PROJECT_TABLE} WHERE id = ?",
                (project_id,),
            ).fetchone()
            return _row_to_project(row) if row else None

    def get_for_user(self, project_id: int, user_id: str) -> AgentBoardProject | None:
        with self._lock, self._connection() as conn:
            row = conn.execute(
                f"SELECT * FROM {PROJECT_TABLE} WHERE id = ? AND user_id = ?",
                (project_id, user_id),
            ).fetchone()
            return _row_to_project(row) if row else None

    def get_by_session_for_user(
        self, session_id: str, user_id: str
    ) -> AgentBoardProject | None:
        with self._lock, self._connection() as conn:
            row = conn.execute(
                f"""
                SELECT p.*
                FROM {PROJECT_TABLE} p
                JOIN {SESSION_TABLE} s ON s.project_id = p.id
                WHERE s.session_id = ? AND p.user_id = ?
                ORDER BY s.created_at ASC
                LIMIT 1
                """,
                (session_id, user_id),
            ).fetchone()
            return _row_to_project(row) if row else None

    def get_by_session(self, session_id: str) -> AgentBoardProject | None:
        with self._lock, self._connection() as conn:
            row = conn.execute(
                f"""
                SELECT p.*
                FROM {PROJECT_TABLE} p
                JOIN {SESSION_TABLE} s ON s.project_id = p.id
                WHERE s.session_id = ?
                ORDER BY s.created_at ASC
                LIMIT 1
                """,
                (session_id,),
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
        gitea_host: str = "",
        gitea_pat: str = "",
    ) -> AgentBoardProject:
        now = _now_iso()
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                f"""
                INSERT INTO {PROJECT_TABLE}
                    (user_id, name, description, dir_path, create_mode, gitea_repo, gitea_host, gitea_pat, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
                """,
                (
                    user_id,
                    name,
                    description,
                    dir_path,
                    create_mode,
                    gitea_repo,
                    gitea_host,
                    gitea_pat,
                    now,
                    now,
                ),
            )
            project_id = cur.lastrowid
            assert project_id is not None
            self.seed_default_agents(project_id, conn)
            row = conn.execute(
                f"SELECT * FROM {PROJECT_TABLE} WHERE id = ? AND user_id = ?",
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
        dir_path: str | None = None,
        gitea_repo: str | None = None,
        gitea_host: str | None = None,
        gitea_pat: str | None = None,
    ) -> AgentBoardProject | None:
        sets: list[str] = []
        params: list[str | int] = []
        if name is not None:
            sets.append("name = ?")
            params.append(name)
        if description is not None:
            sets.append("description = ?")
            params.append(description)
        if dir_path is not None:
            sets.append("dir_path = ?")
            params.append(dir_path)
        if gitea_repo is not None:
            sets.append("gitea_repo = ?")
            params.append(gitea_repo)
        if gitea_host is not None:
            sets.append("gitea_host = ?")
            params.append(gitea_host)
        if gitea_pat is not None:
            sets.append("gitea_pat = ?")
            params.append(gitea_pat)
        if not sets:
            return self.get_for_user(project_id, user_id)
        sets.append("updated_at = ?")
        params.append(_now_iso())
        params.extend([project_id, user_id])
        with self._lock, self._connection() as conn:
            conn.execute(
                f"UPDATE {PROJECT_TABLE} SET {', '.join(sets)} WHERE id = ? AND user_id = ?",
                params,
            )
            row = conn.execute(
                f"SELECT * FROM {PROJECT_TABLE} WHERE id = ? AND user_id = ?",
                (project_id, user_id),
            ).fetchone()
            return _row_to_project(row) if row else None

    def delete_for_user(self, project_id: int, user_id: str) -> bool:
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                f"DELETE FROM {PROJECT_TABLE} WHERE id = ? AND user_id = ?",
                (project_id, user_id),
            )
            return cur.rowcount > 0

    # ── Sessions ────────────────────────────────────────────────────────────

    def list_sessions(self, project_id: int) -> list[AgentBoardSession]:
        with self._lock, self._connection() as conn:
            rows = conn.execute(
                f"SELECT * FROM {SESSION_TABLE} WHERE project_id = ? ORDER BY created_at ASC",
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
    ) -> AgentBoardSession:
        now = _now_iso()
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                f"""
                INSERT INTO {SESSION_TABLE}
                    (project_id, session_id, session_type, label, solution_id, biz_role_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    project_id,
                    session_id,
                    session_type,
                    label,
                    solution_id,
                    biz_role_id,
                    now,
                ),
            )
            row = conn.execute(
                f"SELECT * FROM {SESSION_TABLE} WHERE id = ?",
                (cur.lastrowid,),
            ).fetchone()
            return _row_to_session(row)  # type: ignore[arg-type]

    def remove_session(self, project_id: int, session_id: str) -> bool:
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                f"DELETE FROM {SESSION_TABLE} WHERE project_id = ? AND session_id = ?",
                (project_id, session_id),
            )
            return cur.rowcount > 0

    # ── Agent Configs ──────────────────────────────────────────────────────

    def seed_default_agents(
        self, project_id: int, conn: sqlite3.Connection
    ) -> list[AgentBoardAgentConfig]:
        now = _now_iso()
        configs: list[AgentBoardAgentConfig] = []
        for agent_key, alias, solution_id, biz_role_id, sort_order in _DEFAULT_AGENTS:
            cur = conn.execute(
                f"""
                INSERT OR IGNORE INTO {AGENT_CONFIG_TABLE}
                    (project_id, agent_key, alias, solution_id, biz_role_id, sort_order, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    project_id,
                    agent_key,
                    alias,
                    solution_id,
                    biz_role_id,
                    sort_order,
                    now,
                    now,
                ),
            )
            if cur.lastrowid:
                row = conn.execute(
                    f"SELECT * FROM {AGENT_CONFIG_TABLE} WHERE id = ?",
                    (cur.lastrowid,),
                ).fetchone()
                if row:
                    configs.append(_row_to_agent_config(row))
        self._upgrade_default_agent_config(project_id, conn)
        return configs

    def _upgrade_default_agent_config(
        self, project_id: int, conn: sqlite3.Connection
    ) -> None:
        now = _now_iso()
        conn.execute(
            f"""
            UPDATE {AGENT_CONFIG_TABLE}
            SET solution_id = ?, biz_role_id = ?, updated_at = ?
            WHERE project_id = ?
              AND agent_key = ?
              AND (solution_id IS NULL OR solution_id = '')
              AND (biz_role_id IS NULL OR biz_role_id = '')
            """,
            ("app-dev", "default", now, project_id, "default"),
        )

    def list_agent_configs(self, project_id: int) -> list[AgentBoardAgentConfig]:
        with self._lock, self._connection() as conn:
            self._upgrade_default_agent_config(project_id, conn)
            rows = conn.execute(
                f"SELECT * FROM {AGENT_CONFIG_TABLE} WHERE project_id = ? ORDER BY sort_order ASC, id ASC",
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
    ) -> AgentBoardAgentConfig:
        now = _now_iso()
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                f"""
                INSERT INTO {AGENT_CONFIG_TABLE}
                    (project_id, agent_key, alias, solution_id, biz_role_id, sort_order, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    project_id,
                    agent_key,
                    alias,
                    solution_id,
                    biz_role_id,
                    sort_order,
                    now,
                    now,
                ),
            )
            row = conn.execute(
                f"SELECT * FROM {AGENT_CONFIG_TABLE} WHERE id = ?",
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
    ) -> AgentBoardAgentConfig | None:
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
                f"UPDATE {AGENT_CONFIG_TABLE} SET {', '.join(sets)} WHERE id = ? AND project_id = ?",
                params,
            )
            row = conn.execute(
                f"SELECT * FROM {AGENT_CONFIG_TABLE} WHERE id = ? AND project_id = ?",
                (config_id, project_id),
            ).fetchone()
            return _row_to_agent_config(row) if row else None

    def get_agent_config(
        self, config_id: int, project_id: int
    ) -> AgentBoardAgentConfig | None:
        with self._lock, self._connection() as conn:
            row = conn.execute(
                f"SELECT * FROM {AGENT_CONFIG_TABLE} WHERE id = ? AND project_id = ?",
                (config_id, project_id),
            ).fetchone()
            return _row_to_agent_config(row) if row else None

    def delete_agent_config(self, config_id: int, project_id: int) -> bool:
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                f"DELETE FROM {AGENT_CONFIG_TABLE} WHERE id = ? AND project_id = ?",
                (config_id, project_id),
            )
            return cur.rowcount > 0

    # ── Board Tasks ────────────────────────────────────────────────────────

    def _archive_stale_done_tasks(self, project_id: int, conn: sqlite3.Connection) -> None:
        now = datetime.now(timezone.utc)
        threshold = now - _DONE_AUTO_ARCHIVE_AFTER
        rows = conn.execute(
            f"""
            SELECT id, updated_at
            FROM {TASK_TABLE}
            WHERE project_id = ? AND status = ?
            """,
            (project_id, AgentBoardTaskStatus.DONE),
        ).fetchall()
        stale_ids = [
            row["id"]
            for row in rows
            if (updated_at := _parse_iso_datetime(row["updated_at"])) is not None
            and updated_at <= threshold
        ]
        if not stale_ids:
            return
        archive_time = now.isoformat()
        placeholders = ", ".join("?" for _ in stale_ids)
        conn.execute(
            f"""
            UPDATE {TASK_TABLE}
            SET status = ?, updated_at = ?
            WHERE project_id = ? AND id IN ({placeholders})
            """,
            (AgentBoardTaskStatus.ARCHIVE, archive_time, project_id, *stale_ids),
        )

    def list_tasks(self, project_id: int) -> list[AgentBoardTask]:
        with self._lock, self._connection() as conn:
            self._archive_stale_done_tasks(project_id, conn)
            rows = conn.execute(
                f"SELECT * FROM {TASK_TABLE} WHERE project_id = ? ORDER BY created_at ASC, id ASC",
                (project_id,),
            ).fetchall()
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
    ) -> AgentBoardTask:
        now = _now_iso()
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                f"""
                INSERT INTO {TASK_TABLE}
                    (project_id, title, description, status, assignee_type, assignee_name, agent_config_id, session_id, solution_id, biz_role_id, origin_session_id, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                    origin_session_id,
                    now,
                    now,
                ),
            )
            row = conn.execute(
                f"SELECT * FROM {TASK_TABLE} WHERE id = ?", (cur.lastrowid,)
            ).fetchone()
            return _row_to_task(row)  # type: ignore[arg-type]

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
    ) -> AgentBoardTask | None:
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
                f"UPDATE {TASK_TABLE} SET {', '.join(sets)} WHERE id = ? AND project_id = ?",
                params,
            )
            row = conn.execute(
                f"SELECT * FROM {TASK_TABLE} WHERE id = ? AND project_id = ?",
                (task_id, project_id),
            ).fetchone()
            return _row_to_task(row) if row else None

    def get_task(self, task_id: int, project_id: int) -> AgentBoardTask | None:
        with self._lock, self._connection() as conn:
            row = conn.execute(
                f"SELECT * FROM {TASK_TABLE} WHERE id = ? AND project_id = ?",
                (task_id, project_id),
            ).fetchone()
            return _row_to_task(row) if row else None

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
        with self._lock, self._connection() as conn:
            conn.execute(
                f"""
                INSERT INTO {TASK_EVENT_TABLE}
                    (project_id, task_id, session_id, source_id, kind, description, err_msg, actor, payload_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(task_id, session_id, source_id) DO UPDATE SET
                    kind = excluded.kind,
                    description = excluded.description,
                    err_msg = excluded.err_msg,
                    actor = excluded.actor,
                    payload_json = excluded.payload_json,
                    created_at = excluded.created_at
                """,
                (
                    project_id,
                    task_id,
                    session_id,
                    source_id,
                    kind,
                    description,
                    err_msg,
                    event_actor,
                    payload_json,
                    timestamp,
                ),
            )
            row = conn.execute(
                f"""
                SELECT * FROM {TASK_EVENT_TABLE}
                WHERE task_id = ? AND session_id = ? AND source_id = ?
                """,
                (task_id, session_id, source_id),
            ).fetchone()
            return _row_to_task_event(row) if row else None

    def list_all_task_events(self, project_id: int) -> list[AgentBoardTaskEvent]:
        with self._lock, self._connection() as conn:
            rows = conn.execute(
                f"""
                SELECT * FROM {TASK_EVENT_TABLE}
                WHERE project_id = ?
                ORDER BY created_at ASC, id ASC
                """,
                (project_id,),
            ).fetchall()
            return [_row_to_task_event(row) for row in rows]

    def list_task_events(
        self, project_id: int, task_id: int
    ) -> list[AgentBoardTaskEvent]:
        with self._lock, self._connection() as conn:
            rows = conn.execute(
                f"""
                SELECT * FROM {TASK_EVENT_TABLE}
                WHERE project_id = ? AND task_id = ?
                ORDER BY created_at ASC, id ASC
                """,
                (project_id, task_id),
            ).fetchall()
            return [_row_to_task_event(row) for row in rows]
