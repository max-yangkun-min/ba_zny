"""SQLite-backed session index for host-managed sessions."""

from __future__ import annotations

import sqlite3
import threading
import secrets
import json
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from blade_agent.host.sqlite_utils import connect_sqlite

from . import _index_serialization
from ._index_models import SessionExtraInfo, SessionInfo, SessionShareInfo, SessionStatus
from ._index_serialization import (
    clean_optional as _clean_optional,
    dump_session_env as _dump_session_env,
    escape_like_prefix as _escape_like_prefix,
    extract_task_ids as _extract_task_ids,
    now as _now,
    row_to_info as _row_to_info,
    row_to_share as _row_to_share,
)
from .templates import (
    LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID,
    TemplateId,
    coerce_template_id,
    template_prefix_from_legacy,
)

_load_replay_state = _index_serialization.load_replay_state
_load_session_env = _index_serialization.load_session_env
_load_string_list_json = _index_serialization.load_string_list_json


class SessionIndex:
    """SQLite session index stored at ``workspace/.sessions.db``."""

    _SELECT_COLUMNS = (
        "id, intent, status, created_at, updated_at, plan_summary, user_id, "
        "solution_id, biz_role_id, template_id, model, shared, primary_skill_id, bound_skill_id, "
        "replay_state, is_pinned, pinned_at, is_example, memory_enabled, "
        "is_persistent, is_headless, session_env, compaction_ratio, workspace_id, "
        "disable_tools_json"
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
        # session_id -> (下一个待发序号, 本区间上限)。见 next_sequence。
        self._sequence_blocks: dict[str, tuple[int, int]] = {}
        workspace.mkdir(parents=True, exist_ok=True)
        self._conn = connect_sqlite(
            self._db_path,
            pragmas=("PRAGMA journal_mode=WAL", "PRAGMA busy_timeout=5000"),
        )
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
        self._ensure_column("is_headless", "INTEGER NOT NULL DEFAULT 0")
        self._ensure_column("session_env", "TEXT")
        self._ensure_column("compaction_ratio", "REAL")
        self._ensure_column("workspace_id", "TEXT")
        self._ensure_column("disable_tools_json", "TEXT NOT NULL DEFAULT '[]'")
        self._ensure_share_schema()
        self._ensure_extra_info_schema()
        self._migrate_entry_type_to_template_id()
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
        is_headless: bool = False,
        session_env: dict[str, str] | None = None,
        compaction_ratio: float | None = None,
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
        serialized_session_env = _dump_session_env(session_env)
        with self._lock:
            self._conn.execute(
                "INSERT INTO sessions "
                "(id, intent, status, created_at, updated_at, user_id, "
                "solution_id, biz_role_id, template_id, model, primary_skill_id, "
                "memory_enabled, is_persistent, is_headless, session_env, "
                "compaction_ratio, workspace_id, disable_tools_json) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
                    primary_skill_id,
                    int(memory_enabled),
                    int(is_persistent),
                    int(is_headless),
                    serialized_session_env,
                    compaction_ratio,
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
            is_headless=is_headless,
            session_env=dict(session_env or {}),
            compaction_ratio=compaction_ratio,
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

    def update_solution_binding(
        self,
        session_id: str,
        *,
        solution_id: str | None,
        biz_role_id: str | None,
        template_id: str | None = None,
    ) -> None:
        """把已存在的 session 重新绑到某个 solution / biz_role。

        solution_id 和 template_id 互斥：传 solution_id 就要把 template_id
        置空。biz_role_id 跟着 solution 走，独立传也允许。
        """
        if solution_id is not None and template_id is not None:
            raise ValueError("solution_id and template_id are mutually exclusive")
        with self._lock:
            self._conn.execute(
                "UPDATE sessions SET solution_id=?, biz_role_id=?, "
                "template_id=COALESCE(?, template_id), updated_at=? WHERE id=?",
                (
                    _clean_optional(solution_id),
                    _clean_optional(biz_role_id),
                    _clean_optional(template_id),
                    _now().isoformat(),
                    session_id,
                ),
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
        return None if row is None else _row_to_info(row, legacy_checker=self._legacy_checker)

    @staticmethod
    def _build_filters(
        user_id: str | None = None,
        template_id_prefix: str | None = None,
        solution_id: str | None = None,
    ) -> tuple[str, list[str]]:
        conditions: list[str] = []
        params: list[str] = []
        if user_id is not None:
            conditions.append("user_id=?")
            params.append(user_id)
        if solution_id is not None:
            conditions.append("solution_id=?")
            params.append(solution_id)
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
        solution_id: str | None = None,
    ) -> list[SessionInfo]:
        where_clause, filter_params = self._build_filters(
            user_id,
            template_id_prefix,
            solution_id=solution_id,
        )
        query = f"SELECT {self._SELECT_COLUMNS} FROM sessions{where_clause}"
        params: list[str | int] = list(filter_params)
        query += " ORDER BY is_pinned DESC, pinned_at DESC, created_at DESC"
        if limit is not None:
            query += " LIMIT ? OFFSET ?"
            params.extend((limit, offset))
        with self._lock:
            rows = self._conn.execute(query, params).fetchall()
        return [_row_to_info(row, legacy_checker=self._legacy_checker) for row in rows]

    def count(
        self,
        user_id: str | None = None,
        template_id_prefix: str | None = None,
        solution_id: str | None = None,
    ) -> int:
        where_clause, params = self._build_filters(
            user_id,
            template_id_prefix,
            solution_id=solution_id,
        )
        query = f"SELECT COUNT(*) FROM sessions{where_clause}"
        with self._lock:
            row = self._conn.execute(query, params).fetchone()
        return int(row[0]) if row is not None else 0

    def list_all(
        self,
        user_id: str | None = None,
        template_id_prefix: str | None = None,
        solution_id: str | None = None,
    ) -> list[SessionInfo]:
        return self.list(
            user_id=user_id,
            template_id_prefix=template_id_prefix,
            solution_id=solution_id,
        )

    def list_resumable(self) -> list[SessionInfo]:
        with self._lock:
            rows = self._conn.execute(
                f"SELECT {self._SELECT_COLUMNS} FROM sessions "
                "WHERE status IN (?, ?) ORDER BY updated_at DESC",
                (SessionStatus.INTERRUPTED.value, SessionStatus.RUNNING.value),
            ).fetchall()
        return [_row_to_info(row, legacy_checker=self._legacy_checker) for row in rows]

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
        return [_row_to_info(row, legacy_checker=self._legacy_checker) for row in rows]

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

    def mark_headless(self, session_id: str) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE sessions SET is_headless=1 WHERE id=?",
                (session_id,),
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
        return None if row is None else _row_to_share(row)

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
        return [_row_to_share(row) for row in rows]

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

    # 每次落库预留的序号区间大小。序号只用于投影排序，要求单调递增、允许空洞，
    # 因此可以一次 DB 提交预留一段、之后在内存中分发，把流式高频调用
    #（每个 turn:patch 一次）的 SQLite 写放大降为 1/N。进程重启后从 DB 值
    # 继续，最多跳过一个未用完的区间，不影响排序正确性。
    _SEQUENCE_BLOCK_SIZE = 512

    def next_sequence(self, session_id: str) -> int:
        with self._lock:
            block = self._sequence_blocks.get(session_id)
            if block is None or block[0] > block[1]:
                block = self._reserve_sequence_block(session_id)
            value = block[0]
            self._sequence_blocks[session_id] = (value + 1, block[1])
        return value

    def _reserve_sequence_block(self, session_id: str) -> tuple[int, int]:
        """从 DB 预留一段序号区间，返回 (区间起点, 区间上限)。调用方需持有锁。"""
        cursor = self._conn.execute(
            "UPDATE sessions SET last_sequence=last_sequence + ? WHERE id=?",
            (self._SEQUENCE_BLOCK_SIZE, session_id),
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
        ceiling = int(row[0])
        return (ceiling - self._SEQUENCE_BLOCK_SIZE + 1, ceiling)

    def current_sequence(self, session_id: str) -> int:
        with self._lock:
            block = self._sequence_blocks.get(session_id)
            if block is not None:
                # block[0] 是下一个待发序号，减一即最近发出的序号；
                # 新预留而未分发时等于预留前的 DB 值。
                return block[0] - 1
            row = self._conn.execute(
                "SELECT last_sequence FROM sessions WHERE id=?",
                (session_id,),
            ).fetchone()
        if row is None:
            raise KeyError(f"Session '{session_id}' not found")
        return int(row[0])

    def delete(self, session_id: str) -> bool:
        with self._lock:
            self._sequence_blocks.pop(session_id, None)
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
