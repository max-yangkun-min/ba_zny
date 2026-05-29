"""SQLite-backed session index for host-managed sessions."""

from __future__ import annotations

import sqlite3
import threading
import secrets
import json
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from enum import Enum
from pathlib import Path
from typing import Any

from .templates import (
    LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID,
    TemplateId,
    coerce_template_id,
    legacy_entry_type_from_template_id,
    template_prefix_from_legacy,
)
from ..solutions import CorruptedSessionError, resolve_for_db


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _escape_like_prefix(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _extract_task_ids(value: object) -> set[str]:
    task_ids: set[str] = set()
    if isinstance(value, dict):
        for key, item in value.items():
            if key == "task_id":
                task_id = str(item or "").strip()
                if task_id:
                    task_ids.add(task_id)
            task_ids.update(_extract_task_ids(item))
    if isinstance(value, list):
        for item in value:
            task_ids.update(_extract_task_ids(item))
    return task_ids


class SessionStatus(str, Enum):
    CREATED = "created"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    INTERRUPTED = "interrupted"
    WAITING_FOR_INPUT = "waiting_for_input"


@dataclass(frozen=True, slots=True)
class SessionInfo:
    id: str
    intent: str
    status: SessionStatus
    created_at: datetime
    updated_at: datetime
    plan_summary: str | None = None
    user_id: str | None = None
    solution_id: str | None = None
    biz_role_id: str | None = None
    template_id: str | None = None
    model: str | None = None
    shared: bool = False
    legacy: bool = False
    # v2：ship-attack 页面骨架来源。创建 session 时显式写入后不再变更；
    # 配置快照存在 session_root/.blade/primary-skill.json（见 SessionManager）。
    primary_skill_id: str | None = None
    # ship-attack v2：session 第一次触发某个 skill（斜杠调用或 LLM 自主调用）时
    # 写入；写入后不再变更。与 primary_skill_id 并列，专用于用户手动新建 session
    # 的"延后绑定"场景（见 docs/specs/260424-ship-attack-v2/）。
    bound_skill_id: str | None = None
    replay_state: dict[str, object] | None = None
    is_pinned: bool = False
    pinned_at: datetime | None = None
    is_example: bool = False
    memory_enabled: bool = True
    is_persistent: bool = False
    session_env: dict[str, str] | None = None
    workspace_id: str | None = None
    disable_tools: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class SessionShareInfo:
    token: str
    session_id: str
    created_by: str | None
    created_at: datetime
    expires_at: datetime | None
    revoked: bool = False


@dataclass(frozen=True, slots=True)
class SessionExtraInfo:
    session_id: str
    extra: dict[str, Any]
    created_at: datetime
    updated_at: datetime


class SessionIndex:
    """SQLite session index stored at ``workspace/.sessions.db``."""

    _SELECT_COLUMNS = (
        "id, intent, status, created_at, updated_at, plan_summary, user_id, "
        "solution_id, biz_role_id, template_id, model, shared, primary_skill_id, bound_skill_id, "
        "replay_state, is_pinned, pinned_at, is_example, memory_enabled, "
        "is_persistent, session_env, workspace_id, disable_tools_json"
    )

    def __init__(
        self,
        workspace: Path,
        *,
        legacy_checker: Callable[[str], bool] | None = None,
    ) -> None:
        self._workspace = workspace
        self._db_path = workspace / ".sessions.db"
        self._lock = threading.Lock()
        self._legacy_checker = legacy_checker
        workspace.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(
            str(self._db_path),
            timeout=10,
            check_same_thread=False,
        )
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA busy_timeout=5000")
        self._ensure_schema()

    def set_legacy_checker(
        self,
        checker: Callable[[str], bool] | None,
    ) -> None:
        self._legacy_checker = checker

    def _ensure_schema(self) -> None:
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                intent TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'created',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                plan_summary TEXT,
                user_id TEXT,
                solution_id TEXT,
                biz_role_id TEXT,
                template_id TEXT,
                entry_type TEXT,
                last_sequence INTEGER NOT NULL DEFAULT 0
            )
            """
        )
        self._ensure_column("user_id", "TEXT")
        self._migrate_add_solution_id()
        self._ensure_column("biz_role_id", "TEXT")
        self._ensure_column("template_id", "TEXT")
        self._ensure_column("model", "TEXT")
        self._ensure_column("entry_type", "TEXT")
        self._ensure_column("shared", "INTEGER NOT NULL DEFAULT 0")
        self._ensure_column("primary_skill_id", "TEXT")
        self._ensure_column("bound_skill_id", "TEXT")
        self._ensure_column("replay_state", "TEXT")
        self._ensure_column("last_sequence", "INTEGER NOT NULL DEFAULT 0")
        self._ensure_column("is_pinned", "INTEGER NOT NULL DEFAULT 0")
        self._ensure_column("pinned_at", "TEXT")
        self._ensure_column("is_example", "INTEGER NOT NULL DEFAULT 0")
        self._ensure_column("memory_enabled", "INTEGER NOT NULL DEFAULT 1")
        self._ensure_column("is_persistent", "INTEGER DEFAULT 0")
        self._ensure_column("session_env", "TEXT")
        self._ensure_column("workspace_id", "TEXT")
        self._ensure_column("disable_tools_json", "TEXT NOT NULL DEFAULT '[]'")
        self._ensure_share_schema()
        self._ensure_extra_info_schema()
        self._migrate_entry_type_to_template_id()
        self._backfill_entry_type_from_template_id()
        self._conn.commit()

    def _migrate_add_solution_id(self) -> None:
        self._ensure_column("solution_id", "TEXT")

    def _ensure_column(self, name: str, definition: str) -> None:
        cols = {
            row[1]
            for row in self._conn.execute("PRAGMA table_info(sessions)").fetchall()
        }
        if name not in cols:
            self._conn.execute(f"ALTER TABLE sessions ADD COLUMN {name} {definition}")

    def _ensure_share_schema(self) -> None:
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS session_shares (
                token TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                created_by TEXT,
                created_at TEXT NOT NULL,
                expires_at TEXT,
                revoked INTEGER NOT NULL DEFAULT 0
            )
            """
        )
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_session_shares_session "
            "ON session_shares(session_id)"
        )

    def _ensure_extra_info_schema(self) -> None:
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS session_extra_info (
                session_id TEXT PRIMARY KEY,
                extra_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS session_extra_task_index (
                task_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (task_id, session_id)
            )
            """
        )
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_session_extra_task_task "
            "ON session_extra_task_index(task_id)"
        )
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_session_extra_task_session "
            "ON session_extra_task_index(session_id)"
        )
        indexed_count = self._conn.execute(
            "SELECT COUNT(*) FROM session_extra_task_index"
        ).fetchone()
        if indexed_count is not None and int(indexed_count[0]) > 0:
            return
        rows = self._conn.execute(
            "SELECT session_id, extra_json, created_at, updated_at FROM session_extra_info"
        ).fetchall()
        index_rows: list[tuple[str, str, str, str]] = []
        for session_id, extra_json, created_at, updated_at in rows:
            extra = json.loads(str(extra_json))
            if not isinstance(extra, dict):
                continue
            for task_id in sorted(_extract_task_ids(extra)):
                index_rows.append((task_id, str(session_id), str(created_at), str(updated_at)))
        self._conn.executemany(
            """
            INSERT OR IGNORE INTO session_extra_task_index
                (task_id, session_id, created_at, updated_at)
            VALUES (?, ?, ?, ?)
            """,
            index_rows,
        )

    def _migrate_entry_type_to_template_id(self) -> None:
        self._ensure_column("template_id", "TEXT")
        needs_migration = self._conn.execute(
            "SELECT COUNT(*) FROM sessions WHERE template_id IS NULL"
        ).fetchone()
        if needs_migration is None or int(needs_migration[0]) == 0:
            return
        for old_value, template_id in LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID.items():
            self._conn.execute(
                "UPDATE sessions SET template_id=? "
                "WHERE entry_type=? AND template_id IS NULL",
                (template_id.value, old_value),
            )
        self._conn.execute(
            "UPDATE sessions SET template_id=? "
            "WHERE template_id IS NULL AND (solution_id IS NULL OR solution_id='')",
            (TemplateId.DEFAULT.value,),
        )

    def _backfill_entry_type_from_template_id(self) -> None:
        for template_id in TemplateId:
            legacy_entry_type = legacy_entry_type_from_template_id(template_id)
            if legacy_entry_type is None:
                continue
            self._conn.execute(
                "UPDATE sessions SET entry_type=? "
                "WHERE template_id=? AND (entry_type IS NULL OR entry_type='')",
                (legacy_entry_type, template_id.value),
            )

    def create(
        self,
        session_id: str,
        intent: str,
        user_id: str | None = None,
        solution_id: str | None = None,
        biz_role_id: str | None = None,
        template_id: str | None = None,
        model: str | None = None,
        primary_skill_id: str | None = None,
        memory_enabled: bool = True,
        is_persistent: bool = False,
        session_env: dict[str, str] | None = None,
        workspace_id: str | None = None,
        disable_tools: tuple[str, ...] | list[str] | None = None,
    ) -> SessionInfo:
        now = _now()
        now_str = now.isoformat()
        solution_id = _clean_optional(solution_id)
        biz_role_id = _clean_optional(biz_role_id)
        template_id = _clean_optional(template_id)
        if template_id is not None:
            template_id = coerce_template_id(template_id).value
        if solution_id and template_id == TemplateId.DEFAULT.value:
            template_id = None
        if solution_id and template_id:
            raise ValueError("solution_id and template_id are mutually exclusive")
        if solution_id and primary_skill_id is not None:
            raise ValueError("solution_id and primary_skill_id are mutually exclusive")
        if biz_role_id and not solution_id:
            raise ValueError("biz_role_id requires solution_id")
        workspace_id = _clean_optional(workspace_id)
        disable_tools_json = json.dumps(
            [str(item).strip() for item in (disable_tools or []) if str(item).strip()],
            ensure_ascii=False,
        )
        legacy_entry_type = legacy_entry_type_from_template_id(template_id)
        serialized_session_env = _dump_session_env(session_env)
        with self._lock:
            self._conn.execute(
                "INSERT INTO sessions "
                "(id, intent, status, created_at, updated_at, user_id, "
                "solution_id, biz_role_id, template_id, model, entry_type, primary_skill_id, "
                "memory_enabled, is_persistent, session_env, workspace_id, disable_tools_json) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    session_id,
                    intent,
                    SessionStatus.CREATED.value,
                    now_str,
                    now_str,
                    user_id,
                    solution_id,
                    biz_role_id,
                    template_id,
                    model,
                    legacy_entry_type,
                    primary_skill_id,
                    int(memory_enabled),
                    int(is_persistent),
                    serialized_session_env,
                    workspace_id,
                    disable_tools_json,
                ),
            )
            self._conn.commit()
        return SessionInfo(
            id=session_id,
            intent=intent,
            status=SessionStatus.CREATED,
            created_at=now,
            updated_at=now,
            user_id=user_id,
            solution_id=solution_id,
            biz_role_id=biz_role_id,
            template_id=template_id,
            model=model,
            primary_skill_id=primary_skill_id,
            memory_enabled=memory_enabled,
            is_persistent=is_persistent,
            session_env=dict(session_env or {}),
            workspace_id=workspace_id,
            disable_tools=tuple(
                str(item).strip()
                for item in (disable_tools or [])
                if str(item).strip()
            ),
        )

    def update_session_env(self, session_id: str, session_env: dict[str, str]) -> SessionInfo | None:
        with self._lock:
            cursor = self._conn.execute(
                "UPDATE sessions SET session_env=?, updated_at=? WHERE id=?",
                (_dump_session_env(session_env), _now().isoformat(), session_id),
            )
            self._conn.commit()
        if cursor.rowcount == 0:
            return None
        return self.get(session_id)

    def update_replay_state(
        self,
        session_id: str,
        replay_state: dict[str, object] | None,
    ) -> None:
        serialized = (
            json.dumps(replay_state, ensure_ascii=False, separators=(",", ":"))
            if replay_state is not None
            else None
        )
        with self._lock:
            self._conn.execute(
                "UPDATE sessions SET replay_state=?, updated_at=? WHERE id=?",
                (serialized, _now().isoformat(), session_id),
            )
            self._conn.commit()

    def update_status(
        self,
        session_id: str,
        status: SessionStatus,
        *,
        plan_summary: str | None = None,
    ) -> None:
        now_str = _now().isoformat()
        with self._lock:
            if plan_summary is not None:
                self._conn.execute(
                    "UPDATE sessions SET status=?, updated_at=?, plan_summary=? WHERE id=?",
                    (status.value, now_str, plan_summary, session_id),
                )
            else:
                self._conn.execute(
                    "UPDATE sessions SET status=?, updated_at=? WHERE id=?",
                    (status.value, now_str, session_id),
                )
            self._conn.commit()

    def update_template_id(self, session_id: str, template_id: str) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE sessions SET template_id=?, updated_at=? WHERE id=?",
                (template_id, _now().isoformat(), session_id),
            )
            self._conn.commit()

    def update_intent(self, session_id: str, intent: str) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE sessions SET intent=?, updated_at=? WHERE id=?",
                (intent, _now().isoformat(), session_id),
            )
            self._conn.commit()

    def update_model(self, session_id: str, model: str) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE sessions SET model=?, updated_at=? WHERE id=?",
                (model, _now().isoformat(), session_id),
            )
            self._conn.commit()

    def set_pinned(self, session_id: str, pinned: bool) -> SessionInfo | None:
        """置顶或取消置顶。pinned=True 时记录 pinned_at；False 时清空。

        不更新 updated_at，避免置顶/取消置顶导致会话在时间分组里跳来跳去。
        """
        pinned_at_str = _now().isoformat() if pinned else None
        with self._lock:
            cursor = self._conn.execute(
                "UPDATE sessions SET is_pinned=?, pinned_at=? WHERE id=?",
                (1 if pinned else 0, pinned_at_str, session_id),
            )
            self._conn.commit()
        if cursor.rowcount == 0:
            return None
        return self.get(session_id)

    def set_example(self, session_id: str, is_example: bool) -> SessionInfo | None:
        with self._lock:
            cursor = self._conn.execute(
                "UPDATE sessions SET is_example=? WHERE id=?",
                (1 if is_example else 0, session_id),
            )
            self._conn.commit()
        if cursor.rowcount == 0:
            return None
        return self.get(session_id)

    def set_intent(self, session_id: str, intent: str) -> SessionInfo | None:
        with self._lock:
            cursor = self._conn.execute(
                "UPDATE sessions SET intent=?, updated_at=? WHERE id=?",
                (intent, _now().isoformat(), session_id),
            )
            self._conn.commit()
        if cursor.rowcount == 0:
            return None
        return self.get(session_id)

    def bind_skill_once(
        self,
        session_id: str,
        skill_id: str,
        intent: str,
    ) -> bool:
        """原子地把 bound_skill_id 与 intent 一起写入；仅当当前 bound_skill_id 为 NULL 时生效。

        返回 True 表示本次写入成功（即此调用就是"首次绑定"），False 表示已被其他
        并发调用先写过一次（竞态下仅一次胜出）。用于 ship-attack v2 的"首次触发 skill
        即绑定、绑定后不可变"语义。
        """
        now_str = _now().isoformat()
        with self._lock:
            cursor = self._conn.execute(
                "UPDATE sessions SET bound_skill_id=?, intent=?, updated_at=? "
                "WHERE id=? AND bound_skill_id IS NULL",
                (skill_id, intent, now_str, session_id),
            )
            self._conn.commit()
        return cursor.rowcount > 0

    def release_bound_skill(
        self,
        session_id: str,
        expected_skill_id: str,
        previous_intent: str,
    ) -> bool:
        """回滚一次 `bind_skill_once` 写入。仅当当前 bound_skill_id 仍为 expected_skill_id
        时才会清空，防止误伤其他并发调用成功写入的绑定。返回 True 表示本调用确实回滚了。

        用于 Engine.set_bound_skill 的 primary-skill.json 落盘失败回滚路径：
        DB 胜出但文件写失败时，用这个方法把 bound_skill_id 归 NULL、intent 还原，
        避免留下"DB 已绑定但 snapshot 缺失"的半完成状态。
        """
        now_str = _now().isoformat()
        with self._lock:
            cursor = self._conn.execute(
                "UPDATE sessions SET bound_skill_id=NULL, intent=?, updated_at=? "
                "WHERE id=? AND bound_skill_id=?",
                (previous_intent, now_str, session_id, expected_skill_id),
            )
            self._conn.commit()
        return cursor.rowcount > 0

    def get(self, session_id: str) -> SessionInfo | None:
        with self._lock:
            row = self._conn.execute(
                f"SELECT {self._SELECT_COLUMNS} FROM sessions WHERE id=?",
                (session_id,),
            ).fetchone()
        return None if row is None else self._row_to_info(row)

    @staticmethod
    def _build_filters(
        user_id: str | None = None,
        template_id_prefix: str | None = None,
    ) -> tuple[str, list[str]]:
        conditions: list[str] = []
        params: list[str] = []
        if user_id is not None:
            conditions.append("user_id=?")
            params.append(user_id)
        normalized_prefix = template_prefix_from_legacy(template_id_prefix)
        if normalized_prefix is not None:
            escaped_prefix = f"{_escape_like_prefix(normalized_prefix)}%"
            if normalized_prefix == TemplateId.DEFAULT.value:
                conditions.append(
                    r"(template_id LIKE ? ESCAPE '\' OR solution_id=? OR "
                    r"(template_id IS NULL AND solution_id IS NULL))"
                )
                params.extend((escaped_prefix, normalized_prefix))
            elif normalized_prefix == TemplateId.SKILL_EDITOR.value:
                conditions.append(
                    r"(template_id LIKE ? ESCAPE '\' OR solution_id=?)"
                )
                params.extend((escaped_prefix, normalized_prefix))
            else:
                conditions.append(r"template_id LIKE ? ESCAPE '\'")
                params.append(escaped_prefix)
        where_clause = f" WHERE {' AND '.join(conditions)}" if conditions else ""
        return where_clause, params

    def list(
        self,
        user_id: str | None = None,
        template_id_prefix: str | None = None,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[SessionInfo]:
        where_clause, filter_params = self._build_filters(
            user_id,
            template_id_prefix,
        )
        query = f"SELECT {self._SELECT_COLUMNS} FROM sessions{where_clause}"
        params: list[str | int] = list(filter_params)
        query += " ORDER BY is_pinned DESC, pinned_at DESC, created_at DESC"
        if limit is not None:
            query += " LIMIT ? OFFSET ?"
            params.extend((limit, offset))
        with self._lock:
            rows = self._conn.execute(query, params).fetchall()
        return [self._row_to_info(row) for row in rows]

    def count(
        self,
        user_id: str | None = None,
        template_id_prefix: str | None = None,
    ) -> int:
        where_clause, params = self._build_filters(
            user_id,
            template_id_prefix,
        )
        query = f"SELECT COUNT(*) FROM sessions{where_clause}"
        with self._lock:
            row = self._conn.execute(query, params).fetchone()
        return int(row[0]) if row is not None else 0

    def list_all(
        self,
        user_id: str | None = None,
        template_id_prefix: str | None = None,
    ) -> list[SessionInfo]:
        return self.list(
            user_id=user_id,
            template_id_prefix=template_id_prefix,
        )

    def list_resumable(self) -> list[SessionInfo]:
        with self._lock:
            rows = self._conn.execute(
                f"SELECT {self._SELECT_COLUMNS} FROM sessions "
                "WHERE status IN (?, ?) ORDER BY updated_at DESC",
                (SessionStatus.INTERRUPTED.value, SessionStatus.RUNNING.value),
            ).fetchall()
        return [self._row_to_info(row) for row in rows]

    def list_active_persistent(self, user_id: str) -> list[SessionInfo]:
        with self._lock:
            rows = self._conn.execute(
                f"SELECT {self._SELECT_COLUMNS} FROM sessions "
                "WHERE user_id=? AND is_persistent=1 AND status IN (?, ?, ?) "
                "ORDER BY updated_at DESC",
                (
                    user_id,
                    SessionStatus.CREATED.value,
                    SessionStatus.RUNNING.value,
                    SessionStatus.WAITING_FOR_INPUT.value,
                ),
            ).fetchall()
        return [self._row_to_info(row) for row in rows]

    def find_stale_unpinned(self, cutoff: datetime) -> list[str]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id FROM sessions WHERE is_pinned=0 AND updated_at < ?",
                (cutoff.isoformat(),),
            ).fetchall()
        return [str(row[0]) for row in rows]

    def update_shared(self, session_id: str, shared: bool) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE sessions SET shared=?, updated_at=? WHERE id=?",
                (int(shared), _now().isoformat(), session_id),
            )
            self._conn.commit()

    def update_memory_enabled(self, session_id: str, enabled: bool) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE sessions SET memory_enabled=?, updated_at=? WHERE id=?",
                (int(enabled), _now().isoformat(), session_id),
            )
            self._conn.commit()

    def create_share(
        self,
        session_id: str,
        user_id: str | None,
        ttl_seconds: int | None = None,
    ) -> str:
        now = _now()
        expires_at = (
            now + timedelta(seconds=ttl_seconds)
            if ttl_seconds is not None
            else None
        )
        params = (
            session_id,
            user_id,
            now.isoformat(),
            expires_at.isoformat() if expires_at is not None else None,
        )
        with self._lock:
            for _ in range(5):
                token = secrets.token_urlsafe(32)
                try:
                    self._conn.execute(
                        "INSERT INTO session_shares "
                        "(token, session_id, created_by, created_at, expires_at) "
                        "VALUES (?, ?, ?, ?, ?)",
                        (token, *params),
                    )
                except sqlite3.IntegrityError:
                    continue
                self._conn.commit()
                return token
            raise RuntimeError("failed to allocate unique share token")

    def revoke_share(self, token: str, session_id: str | None = None) -> bool:
        query = "UPDATE session_shares SET revoked=1 WHERE token=?"
        params: list[str] = [token]
        if session_id is not None:
            query += " AND session_id=?"
            params.append(session_id)
        with self._lock:
            cursor = self._conn.execute(query, params)
            self._conn.commit()
        return cursor.rowcount > 0

    def get_share(self, token: str) -> SessionShareInfo | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT token, session_id, created_by, created_at, expires_at, revoked "
                "FROM session_shares WHERE token=?",
                (token,),
            ).fetchone()
        return None if row is None else self._row_to_share(row)

    def resolve_share(self, token: str) -> str | None:
        share = self.get_share(token)
        if share is None or share.revoked:
            return None
        if share.expires_at is not None and share.expires_at < _now():
            return None
        return share.session_id

    def list_shares(self, session_id: str) -> list[SessionShareInfo]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT token, session_id, created_by, created_at, expires_at, revoked "
                "FROM session_shares WHERE session_id=? ORDER BY created_at DESC",
                (session_id,),
            ).fetchall()
        return [self._row_to_share(row) for row in rows]

    def upsert_extra_info(
        self,
        session_id: str,
        extra: dict[str, Any],
    ) -> SessionExtraInfo:
        now = _now()
        now_text = now.isoformat()
        extra_json = json.dumps(extra, ensure_ascii=False, sort_keys=True)
        task_ids = sorted(_extract_task_ids(extra))
        with self._lock:
            row = self._conn.execute(
                "SELECT created_at FROM session_extra_info WHERE session_id=?",
                (session_id,),
            ).fetchone()
            created_at_text = str(row[0]) if row is not None else now_text
            self._conn.execute(
                """
                INSERT INTO session_extra_info
                    (session_id, extra_json, created_at, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    extra_json=excluded.extra_json,
                    updated_at=excluded.updated_at
                """,
                (session_id, extra_json, created_at_text, now_text),
            )
            self._conn.execute(
                "DELETE FROM session_extra_task_index WHERE session_id=?",
                (session_id,),
            )
            self._conn.executemany(
                """
                INSERT INTO session_extra_task_index
                    (task_id, session_id, created_at, updated_at)
                VALUES (?, ?, ?, ?)
                """,
                [(task_id, session_id, now_text, now_text) for task_id in task_ids],
            )
            self._conn.commit()
        return SessionExtraInfo(
            session_id=session_id,
            extra=extra,
            created_at=datetime.fromisoformat(created_at_text),
            updated_at=now,
        )

    def get_extra_info(self, session_id: str) -> SessionExtraInfo | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT session_id, extra_json, created_at, updated_at "
                "FROM session_extra_info WHERE session_id=?",
                (session_id,),
            ).fetchone()
        if row is None:
            return None
        extra = json.loads(str(row[1]))
        if not isinstance(extra, dict):
            extra = {}
        return SessionExtraInfo(
            session_id=str(row[0]),
            extra=extra,
            created_at=datetime.fromisoformat(str(row[2])),
            updated_at=datetime.fromisoformat(str(row[3])),
        )

    def find_extra_info_by_task_id(self, task_id: str) -> list[SessionExtraInfo]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT info.session_id, info.extra_json, info.created_at, info.updated_at "
                "FROM session_extra_task_index idx "
                "JOIN session_extra_info info ON info.session_id = idx.session_id "
                "WHERE idx.task_id=? ORDER BY idx.updated_at DESC",
                (task_id,),
            ).fetchall()
        result: list[SessionExtraInfo] = []
        for row in rows:
            extra = json.loads(str(row[1]))
            if not isinstance(extra, dict):
                continue
            result.append(
                SessionExtraInfo(
                    session_id=str(row[0]),
                    extra=extra,
                    created_at=datetime.fromisoformat(str(row[2])),
                    updated_at=datetime.fromisoformat(str(row[3])),
                )
            )
        return result

    def next_sequence(self, session_id: str) -> int:
        with self._lock:
            cursor = self._conn.execute(
                "UPDATE sessions SET last_sequence=last_sequence + 1 WHERE id=?",
                (session_id,),
            )
            if cursor.rowcount == 0:
                self._conn.rollback()
                raise KeyError(f"Session '{session_id}' not found")
            row = self._conn.execute(
                "SELECT last_sequence FROM sessions WHERE id=?",
                (session_id,),
            ).fetchone()
            if row is None:
                self._conn.rollback()
                raise KeyError(f"Session '{session_id}' not found")
            self._conn.commit()
        return int(row[0])

    def current_sequence(self, session_id: str) -> int:
        with self._lock:
            row = self._conn.execute(
                "SELECT last_sequence FROM sessions WHERE id=?",
                (session_id,),
            ).fetchone()
        if row is None:
            raise KeyError(f"Session '{session_id}' not found")
        return int(row[0])

    def delete(self, session_id: str) -> bool:
        with self._lock:
            cursor = self._conn.execute("DELETE FROM sessions WHERE id=?", (session_id,))
            self._conn.execute(
                "DELETE FROM session_shares WHERE session_id=?",
                (session_id,),
            )
            self._conn.execute(
                "DELETE FROM session_extra_info WHERE session_id=?",
                (session_id,),
            )
            self._conn.execute(
                "DELETE FROM session_extra_task_index WHERE session_id=?",
                (session_id,),
            )
            self._conn.commit()
        return cursor.rowcount > 0

    def close(self) -> None:
        self._conn.close()

    def _row_to_info(self, row: tuple[object, ...]) -> SessionInfo:
        (
            sid,
            intent,
            status,
            created,
            updated,
            summary,
            uid,
            solution_id,
            biz_role_id,
            template_id,
            model,
            shared,
            primary_skill_id,
            bound_skill_id,
            replay_state,
            is_pinned,
            pinned_at,
            is_example,
            memory_enabled,
            is_persistent,
            session_env,
            workspace_id,
            disable_tools_json,
        ) = row
        session_id = str(sid)
        clean_solution_id = _clean_optional(None if solution_id is None else str(solution_id))
        clean_template_id = _clean_optional(None if template_id is None else str(template_id))
        if clean_solution_id and clean_template_id == TemplateId.DEFAULT.value:
            clean_template_id = None
        if clean_solution_id and clean_template_id:
            raise CorruptedSessionError(
                f"session {session_id!r} has both solution_id={clean_solution_id!r} "
                f"and template_id={clean_template_id!r}"
            )
        if clean_template_id is not None:
            try:
                clean_template_id = coerce_template_id(clean_template_id).value
            except ValueError:
                pass
        resolved = resolve_for_db(
            solution_id=clean_solution_id,
            template_id=clean_template_id,
        )
        clean_solution_id = resolved.id if resolved.kind == "solution" else None
        clean_template_id = (
            resolved.id
            if resolved.kind == "template" and resolved.id != TemplateId.DEFAULT.value
            else None
        )
        return SessionInfo(
            id=session_id,
            intent=str(intent),
            status=SessionStatus(str(status)),
            created_at=datetime.fromisoformat(str(created).replace("Z", "+00:00")),
            updated_at=datetime.fromisoformat(str(updated).replace("Z", "+00:00")),
            plan_summary=None if summary is None else str(summary),
            user_id=None if uid is None else str(uid),
            solution_id=clean_solution_id,
            template_id=clean_template_id,
            biz_role_id=None if biz_role_id is None else str(biz_role_id),
            model=None if model is None else str(model),
            shared=bool(shared) if shared is not None else False,
            legacy=self._legacy_checker(session_id) if self._legacy_checker is not None else False,
            primary_skill_id=None if primary_skill_id is None else str(primary_skill_id),
            bound_skill_id=None if bound_skill_id is None else str(bound_skill_id),
            replay_state=_load_replay_state(replay_state),
            is_pinned=bool(is_pinned) if is_pinned is not None else False,
            pinned_at=(
                None
                if pinned_at is None
                else datetime.fromisoformat(str(pinned_at).replace("Z", "+00:00"))
            ),
            is_example=bool(is_example) if is_example is not None else False,
            memory_enabled=bool(memory_enabled) if memory_enabled is not None else True,
            is_persistent=bool(is_persistent) if is_persistent is not None else False,
            session_env=_load_session_env(session_env),
            workspace_id=None if workspace_id is None else str(workspace_id),
            disable_tools=tuple(
                item
                for item in _load_string_list_json(disable_tools_json)
                if item.strip()
            ),
        )


def _load_string_list_json(value: object) -> list[str]:
    if value in (None, ""):
        return []
    try:
        data = json.loads(str(value))
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    return [str(item) for item in data if isinstance(item, (str, int, float))]

    @staticmethod
    def _row_to_share(row: tuple[object, ...]) -> SessionShareInfo:
        token, session_id, created_by, created_at, expires_at, revoked = row
        return SessionShareInfo(
            token=str(token),
            session_id=str(session_id),
            created_by=None if created_by is None else str(created_by),
            created_at=datetime.fromisoformat(str(created_at).replace("Z", "+00:00")),
            expires_at=(
                None
                if expires_at is None
                else datetime.fromisoformat(str(expires_at).replace("Z", "+00:00"))
            ),
            revoked=bool(revoked),
        )


def _clean_optional(value: str | None) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _load_replay_state(value: object) -> dict[str, object] | None:
    if value is None:
        return None
    try:
        loaded = json.loads(str(value))
    except (TypeError, ValueError):
        return None
    return loaded if isinstance(loaded, dict) else None


def _dump_session_env(value: dict[str, str] | None) -> str:
    return json.dumps(dict(value or {}), ensure_ascii=False, separators=(",", ":"))


def _load_session_env(value: object) -> dict[str, str]:
    if value is None:
        return {}
    try:
        loaded = json.loads(str(value))
    except (TypeError, ValueError):
        return {}
    if not isinstance(loaded, dict):
        return {}
    return {str(key): str(item) for key, item in loaded.items()}
