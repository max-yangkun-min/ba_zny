"""Scheduled task store backed by the shared sessions SQLite database."""

from __future__ import annotations

import sqlite3
import threading
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from blade_agent.host.sqlite_utils import connect_sqlite
from croniter import CroniterError, croniter

DEFAULT_TIMEZONE = "Asia/Shanghai"
RUNNING_STATUS = "running"
TERMINAL_RUN_STATUSES = {"completed", "failed", "skipped", "interrupted"}
ERROR_MAX_LENGTH = 2000


class ScheduledTaskError(Exception):
    """Base exception for scheduled task store errors."""


class ScheduledTaskNotFound(ScheduledTaskError):
    """Task does not exist or does not belong to the user."""


class ScheduledTaskRunNotFound(ScheduledTaskError):
    """Run does not exist or does not belong to the user."""


@dataclass(frozen=True)
class ScheduledTask:
    id: str
    user_id: str
    title: str
    prompt: str
    cron: str
    timezone: str
    enabled: bool
    expires_at: datetime | None
    skip_confirmations: bool
    model: str | None
    next_run_at: datetime | None
    last_run_at: datetime | None
    created_at: datetime
    updated_at: datetime


@dataclass(frozen=True)
class ScheduledTaskRun:
    id: str
    task_id: str
    user_id: str
    session_id: str | None
    status: str
    error: str | None
    triggered_at: datetime
    finished_at: datetime | None


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat()


def _parse_dt(raw: str | None) -> datetime | None:
    if raw is None:
        return None
    parsed = datetime.fromisoformat(raw)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _bool(raw: Any) -> bool:
    return bool(int(raw))


def _row_to_task(row: sqlite3.Row) -> ScheduledTask:
    return ScheduledTask(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        title=str(row["title"]),
        prompt=str(row["prompt"]),
        cron=str(row["cron"]),
        timezone=str(row["timezone"]),
        enabled=_bool(row["enabled"]),
        expires_at=_parse_dt(row["expires_at"]),
        skip_confirmations=_bool(row["skip_confirmations"]),
        model=row["model"],
        next_run_at=_parse_dt(row["next_run_at"]),
        last_run_at=_parse_dt(row["last_run_at"]),
        created_at=_parse_dt(row["created_at"]) or _now(),
        updated_at=_parse_dt(row["updated_at"]) or _now(),
    )


def _row_to_run(row: sqlite3.Row) -> ScheduledTaskRun:
    return ScheduledTaskRun(
        id=str(row["id"]),
        task_id=str(row["task_id"]),
        user_id=str(row["user_id"]),
        session_id=row["session_id"],
        status=str(row["status"]),
        error=row["error"],
        triggered_at=_parse_dt(row["triggered_at"]) or _now(),
        finished_at=_parse_dt(row["finished_at"]),
    )


def validate_cron(value: str) -> str:
    cleaned = value.strip()
    if len(cleaned.split()) != 5 or not croniter.is_valid(cleaned):
        raise ValueError("cron must be a valid 5-field expression")
    _next_cron_run(cleaned, _now())
    return cleaned


def validate_timezone(value: str) -> str:
    cleaned = value.strip() or DEFAULT_TIMEZONE
    try:
        ZoneInfo(cleaned)
    except ZoneInfoNotFoundError as exc:
        raise ValueError(f"timezone is not supported: {cleaned}") from exc
    return cleaned


def _validate_update_text(name: str, value: Any) -> str:
    if value is None:
        raise ValueError(f"{name} must not be null")
    cleaned = str(value).strip()
    if not cleaned:
        raise ValueError(f"{name} must not be empty")
    return cleaned


def _validate_update_bool(name: str, value: Any) -> int:
    if value is None:
        raise ValueError(f"{name} must not be null")
    if not isinstance(value, bool):
        raise ValueError(f"{name} must be bool")
    return int(value)


def _next_cron_run(cron: str, base: datetime) -> datetime:
    try:
        return croniter(cron, base).get_next(datetime)
    except CroniterError as exc:
        raise ValueError("cron must be able to produce a future run") from exc


def compute_next_run(cron: str, timezone_name: str, now: datetime | None = None) -> datetime:
    cleaned_cron = validate_cron(cron)
    cleaned_timezone = validate_timezone(timezone_name)
    base_utc = now or _now()
    if base_utc.tzinfo is None:
        base_utc = base_utc.replace(tzinfo=timezone.utc)
    local_base = base_utc.astimezone(ZoneInfo(cleaned_timezone))
    next_local = _next_cron_run(cleaned_cron, local_base)
    return next_local.astimezone(timezone.utc)


_TASK_COLS = """
id, user_id, title, prompt, cron, timezone, enabled, expires_at, skip_confirmations,
model, next_run_at, last_run_at, created_at, updated_at
"""
_RUN_COLS = "id, task_id, user_id, session_id, status, error, triggered_at, finished_at"


class ScheduledTaskStore:
    """Application wrapper for scheduled task tables."""

    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._lock = threading.Lock()
        with self._connection() as conn:
            self._ensure_schema(conn)

    @contextmanager
    def _connection(self):
        conn = connect_sqlite(
            self._db_path,
            row_factory=sqlite3.Row,
            pragmas=(
                "PRAGMA journal_mode=WAL",
                "PRAGMA busy_timeout=5000",
                "PRAGMA foreign_keys=ON",
            ),
        )
        try:
            yield conn
        finally:
            conn.close()

    def _ensure_schema(self, conn: sqlite3.Connection) -> None:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS scheduled_tasks (
              id TEXT PRIMARY KEY,
              user_id TEXT NOT NULL,
              title TEXT NOT NULL,
              prompt TEXT NOT NULL,
              cron TEXT NOT NULL,
              timezone TEXT NOT NULL,
              enabled INTEGER NOT NULL,
              expires_at TEXT NULL,
              skip_confirmations INTEGER NOT NULL,
              model TEXT NULL,
              next_run_at TEXT NULL,
              last_run_at TEXT NULL,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS scheduled_task_runs (
              id TEXT PRIMARY KEY,
              task_id TEXT NOT NULL,
              user_id TEXT NOT NULL,
              session_id TEXT NULL,
              status TEXT NOT NULL,
              error TEXT NULL,
              triggered_at TEXT NOT NULL,
              finished_at TEXT NULL,
              FOREIGN KEY(task_id) REFERENCES scheduled_tasks(id) ON DELETE CASCADE
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_user ON scheduled_tasks(user_id)")
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due
            ON scheduled_tasks(enabled, next_run_at)
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task ON scheduled_task_runs(task_id)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_user ON scheduled_task_runs(user_id)"
        )
        conn.commit()

    def create(
        self,
        user_id: str,
        *,
        title: str,
        prompt: str,
        cron: str,
        timezone_name: str = DEFAULT_TIMEZONE,
        enabled: bool = True,
        expires_at: datetime | None = None,
        skip_confirmations: bool = False,
        model: str | None = None,
        now: datetime | None = None,
    ) -> ScheduledTask:
        cleaned_title = title.strip()
        cleaned_prompt = prompt.strip()
        if not cleaned_title:
            raise ValueError("title must not be empty")
        if not cleaned_prompt:
            raise ValueError("prompt must not be empty")
        cleaned_cron = validate_cron(cron)
        cleaned_timezone = validate_timezone(timezone_name)
        current = now or _now()
        next_run_at = compute_next_run(cleaned_cron, cleaned_timezone, current) if enabled else None
        task_id = uuid.uuid4().hex

        with self._lock, self._connection() as conn:
            conn.execute(
                """
                INSERT INTO scheduled_tasks
                  (id, user_id, title, prompt, cron, timezone, enabled, expires_at,
                   skip_confirmations, model, next_run_at, last_run_at, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
                """,
                (
                    task_id,
                    user_id,
                    cleaned_title,
                    cleaned_prompt,
                    cleaned_cron,
                    cleaned_timezone,
                    int(enabled),
                    _iso(expires_at),
                    int(skip_confirmations),
                    model.strip() if model and model.strip() else None,
                    _iso(next_run_at),
                    _iso(current),
                    _iso(current),
                ),
            )
            conn.commit()
        task = self.get(user_id, task_id)
        assert task is not None
        return task

    def update(self, user_id: str, task_id: str, **fields: Any) -> ScheduledTask:
        if not fields:
            task = self.get(user_id, task_id)
            if task is None:
                raise ScheduledTaskNotFound(task_id)
            return task

        current = fields.pop("now", _now())
        allowed = {
            "title",
            "prompt",
            "cron",
            "timezone",
            "enabled",
            "expires_at",
            "skip_confirmations",
            "model",
        }
        unknown = set(fields) - allowed
        if unknown:
            raise ValueError(f"unknown fields: {', '.join(sorted(unknown))}")

        existing = self.get(user_id, task_id)
        if existing is None:
            raise ScheduledTaskNotFound(task_id)

        values: dict[str, Any] = {}
        if "title" in fields:
            values["title"] = _validate_update_text("title", fields["title"])
        if "prompt" in fields:
            values["prompt"] = _validate_update_text("prompt", fields["prompt"])
        if "cron" in fields:
            values["cron"] = validate_cron(str(fields["cron"]))
        if "timezone" in fields:
            values["timezone"] = validate_timezone(str(fields["timezone"]))
        if "enabled" in fields:
            values["enabled"] = _validate_update_bool("enabled", fields["enabled"])
        if "expires_at" in fields:
            values["expires_at"] = _iso(fields["expires_at"])
        if "skip_confirmations" in fields:
            values["skip_confirmations"] = _validate_update_bool(
                "skip_confirmations",
                fields["skip_confirmations"],
            )
        if "model" in fields:
            model = fields["model"]
            values["model"] = model.strip() if isinstance(model, str) and model.strip() else None

        cron_value = values.get("cron", existing.cron)
        timezone_value = values.get("timezone", existing.timezone)
        enabled_value = bool(values.get("enabled", existing.enabled))
        expires_at_value = values.get("expires_at", _iso(existing.expires_at))
        schedule_changed = (
            cron_value != existing.cron
            or timezone_value != existing.timezone
            or enabled_value != existing.enabled
            or expires_at_value != _iso(existing.expires_at)
        )
        if schedule_changed:
            values["next_run_at"] = (
                _iso(compute_next_run(cron_value, timezone_value, current)) if enabled_value else None
            )
        values["updated_at"] = _iso(current)

        assignments = ", ".join(f"{name} = ?" for name in values)
        params = [*values.values(), task_id, user_id]
        with self._lock, self._connection() as conn:
            cursor = conn.execute(
                f"UPDATE scheduled_tasks SET {assignments} WHERE id = ? AND user_id = ?",
                params,
            )
            conn.commit()
            if cursor.rowcount == 0:
                raise ScheduledTaskNotFound(task_id)
        updated = self.get(user_id, task_id)
        assert updated is not None
        return updated

    def delete(self, user_id: str, task_id: str) -> None:
        with self._lock, self._connection() as conn:
            conn.execute(
                "DELETE FROM scheduled_task_runs WHERE task_id = ? AND user_id = ?",
                (task_id, user_id),
            )
            cursor = conn.execute(
                "DELETE FROM scheduled_tasks WHERE id = ? AND user_id = ?",
                (task_id, user_id),
            )
            conn.commit()
            if cursor.rowcount == 0:
                raise ScheduledTaskNotFound(task_id)

    def get(self, user_id: str, task_id: str) -> ScheduledTask | None:
        with self._connection() as conn:
            row = conn.execute(
                f"SELECT {_TASK_COLS} FROM scheduled_tasks WHERE id = ? AND user_id = ?",
                (task_id, user_id),
            ).fetchone()
        return None if row is None else _row_to_task(row)

    def list(self, user_id: str) -> list[ScheduledTask]:
        with self._connection() as conn:
            rows = conn.execute(
                f"""
                SELECT {_TASK_COLS} FROM scheduled_tasks
                WHERE user_id = ?
                ORDER BY created_at DESC
                """,
                (user_id,),
            ).fetchall()
        return [_row_to_task(row) for row in rows]

    def list_due(self, now: datetime | None = None) -> list[ScheduledTask]:
        current = _iso(now or _now())
        with self._connection() as conn:
            rows = conn.execute(
                f"""
                SELECT {_TASK_COLS} FROM scheduled_tasks
                WHERE enabled = 1
                  AND next_run_at IS NOT NULL
                  AND next_run_at <= ?
                  AND (expires_at IS NULL OR expires_at > ?)
                ORDER BY next_run_at ASC
                """,
                (current, current),
            ).fetchall()
        return [_row_to_task(row) for row in rows]

    def claim_due(self, task_id: str, now: datetime | None = None) -> ScheduledTask | None:
        current = now or _now()
        with self._lock, self._connection() as conn:
            row = conn.execute(
                f"SELECT {_TASK_COLS} FROM scheduled_tasks WHERE id = ?",
                (task_id,),
            ).fetchone()
            if row is None:
                return None
            task = _row_to_task(row)
            next_run_at = compute_next_run(task.cron, task.timezone, current)
            cursor = conn.execute(
                """
                UPDATE scheduled_tasks
                SET next_run_at = ?, last_run_at = ?, updated_at = ?
                WHERE id = ?
                  AND enabled = 1
                  AND next_run_at IS NOT NULL
                  AND next_run_at <= ?
                  AND (expires_at IS NULL OR expires_at > ?)
                """,
                (
                    _iso(next_run_at),
                    _iso(current),
                    _iso(current),
                    task_id,
                    _iso(current),
                    _iso(current),
                ),
            )
            conn.commit()
            if cursor.rowcount == 0:
                return None
            claimed = conn.execute(
                f"SELECT {_TASK_COLS} FROM scheduled_tasks WHERE id = ?",
                (task_id,),
            ).fetchone()
        return None if claimed is None else _row_to_task(claimed)

    def has_running_run(self, task_id: str) -> bool:
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT 1 FROM scheduled_task_runs
                WHERE task_id = ? AND status = ? AND finished_at IS NULL
                LIMIT 1
                """,
                (task_id, RUNNING_STATUS),
            ).fetchone()
        return row is not None

    def create_run(
        self,
        task_id: str,
        user_id: str,
        *,
        status: str = RUNNING_STATUS,
        session_id: str | None = None,
        error: str | None = None,
        triggered_at: datetime | None = None,
        finished_at: datetime | None = None,
    ) -> ScheduledTaskRun:
        if status != RUNNING_STATUS and status not in TERMINAL_RUN_STATUSES:
            raise ValueError(f"unsupported run status: {status}")
        run_id = uuid.uuid4().hex
        current = triggered_at or _now()
        finish = finished_at
        if status in TERMINAL_RUN_STATUSES and finish is None:
            finish = current
        truncated_error = error[:ERROR_MAX_LENGTH] if error else None
        with self._lock, self._connection() as conn:
            conn.execute(
                """
                INSERT INTO scheduled_task_runs
                  (id, task_id, user_id, session_id, status, error, triggered_at, finished_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    run_id,
                    task_id,
                    user_id,
                    session_id,
                    status,
                    truncated_error,
                    _iso(current),
                    _iso(finish),
                ),
            )
            conn.commit()
        run = self.get_run(user_id, run_id)
        assert run is not None
        return run

    def finish_run(
        self,
        user_id: str,
        run_id: str,
        *,
        status: str,
        error: str | None = None,
        finished_at: datetime | None = None,
    ) -> ScheduledTaskRun:
        if status not in TERMINAL_RUN_STATUSES:
            raise ValueError(f"run status must be terminal: {status}")
        finish = finished_at or _now()
        truncated_error = error[:ERROR_MAX_LENGTH] if error else None
        with self._lock, self._connection() as conn:
            cursor = conn.execute(
                """
                UPDATE scheduled_task_runs
                SET status = ?, error = ?, finished_at = ?
                WHERE id = ? AND user_id = ?
                """,
                (status, truncated_error, _iso(finish), run_id, user_id),
            )
            conn.commit()
            if cursor.rowcount == 0:
                raise ScheduledTaskRunNotFound(run_id)
        run = self.get_run(user_id, run_id)
        assert run is not None
        return run

    def mark_running_interrupted(self, finished_at: datetime | None = None) -> int:
        finish = finished_at or _now()
        with self._lock, self._connection() as conn:
            cursor = conn.execute(
                """
                UPDATE scheduled_task_runs
                SET status = 'interrupted', finished_at = ?
                WHERE status = ? AND finished_at IS NULL
                """,
                (_iso(finish), RUNNING_STATUS),
            )
            conn.commit()
        return int(cursor.rowcount)

    def get_run(self, user_id: str, run_id: str) -> ScheduledTaskRun | None:
        with self._connection() as conn:
            row = conn.execute(
                f"SELECT {_RUN_COLS} FROM scheduled_task_runs WHERE id = ? AND user_id = ?",
                (run_id, user_id),
            ).fetchone()
        return None if row is None else _row_to_run(row)

    def list_runs(self, user_id: str, task_id: str) -> list[ScheduledTaskRun]:
        with self._connection() as conn:
            rows = conn.execute(
                f"""
                SELECT {_RUN_COLS} FROM scheduled_task_runs
                WHERE user_id = ? AND task_id = ?
                ORDER BY triggered_at DESC
                """,
                (user_id, task_id),
            ).fetchall()
        return [_row_to_run(row) for row in rows]
