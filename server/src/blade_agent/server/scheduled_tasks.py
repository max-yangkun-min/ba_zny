"""Scheduled task store — SQLAlchemy ORM 版，共用 server 平台库。"""

from __future__ import annotations

import threading
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import sqlalchemy as sa
from croniter import CroniterError, croniter
from sqlalchemy.orm import Session

from . import db
from .db_models import ScheduledTaskRow, ScheduledTaskRunRow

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


# select 时按此顺序取列(positional row 读取，而非整实体 select)——整实体
# select 在 declarative Column() 风格(非 Mapped[T])下，实例属性的静态类型仍是
# Column[T] 而非 T，会被 pyright 判为类型不匹配；按显式列 select 规避。
_TASK_COLUMNS = (
    ScheduledTaskRow.id,
    ScheduledTaskRow.user_id,
    ScheduledTaskRow.title,
    ScheduledTaskRow.prompt,
    ScheduledTaskRow.cron,
    ScheduledTaskRow.timezone,
    ScheduledTaskRow.enabled,
    ScheduledTaskRow.expires_at,
    ScheduledTaskRow.skip_confirmations,
    ScheduledTaskRow.model,
    ScheduledTaskRow.next_run_at,
    ScheduledTaskRow.last_run_at,
    ScheduledTaskRow.created_at,
    ScheduledTaskRow.updated_at,
)
_RUN_COLUMNS = (
    ScheduledTaskRunRow.id,
    ScheduledTaskRunRow.task_id,
    ScheduledTaskRunRow.user_id,
    ScheduledTaskRunRow.session_id,
    ScheduledTaskRunRow.status,
    ScheduledTaskRunRow.error,
    ScheduledTaskRunRow.triggered_at,
    ScheduledTaskRunRow.finished_at,
)


def _row_to_task(row) -> ScheduledTask:  # noqa: ANN001
    return ScheduledTask(
        id=str(row[0]),
        user_id=str(row[1]),
        title=str(row[2]),
        prompt=str(row[3]),
        cron=str(row[4]),
        timezone=str(row[5]),
        enabled=bool(row[6]),
        expires_at=_parse_dt(row[7]),
        skip_confirmations=bool(row[8]),
        model=row[9],
        next_run_at=_parse_dt(row[10]),
        last_run_at=_parse_dt(row[11]),
        created_at=_parse_dt(row[12]) or _now(),
        updated_at=_parse_dt(row[13]) or _now(),
    )


def _row_to_run(row) -> ScheduledTaskRun:  # noqa: ANN001
    return ScheduledTaskRun(
        id=str(row[0]),
        task_id=str(row[1]),
        user_id=str(row[2]),
        session_id=row[3],
        status=str(row[4]),
        error=row[5],
        triggered_at=_parse_dt(row[6]) or _now(),
        finished_at=_parse_dt(row[7]),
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


def _validate_update_bool(name: str, value: Any) -> bool:
    if value is None:
        raise ValueError(f"{name} must not be null")
    if not isinstance(value, bool):
        raise ValueError(f"{name} must be bool")
    return bool(value)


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


class ScheduledTaskStore:
    """Application wrapper for scheduled task tables."""

    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._lock = threading.Lock()
        self._sessionmaker = db.get_sessionmaker(db_path)

    def _session(self) -> Session:
        return self._sessionmaker()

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

        with self._lock, self._session() as s:
            s.execute(
                sa.insert(ScheduledTaskRow).values(
                    id=task_id,
                    user_id=user_id,
                    title=cleaned_title,
                    prompt=cleaned_prompt,
                    cron=cleaned_cron,
                    timezone=cleaned_timezone,
                    enabled=bool(enabled),
                    expires_at=_iso(expires_at),
                    skip_confirmations=bool(skip_confirmations),
                    model=model.strip() if model and model.strip() else None,
                    next_run_at=_iso(next_run_at),
                    last_run_at=None,
                    created_at=_iso(current),
                    updated_at=_iso(current),
                )
            )
            s.commit()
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

        with self._lock, self._session() as s:
            result = s.execute(
                sa.update(ScheduledTaskRow)
                .where(ScheduledTaskRow.id == task_id, ScheduledTaskRow.user_id == user_id)
                .values(**values)
            )
            s.commit()
            if db.rowcount(result) == 0:
                raise ScheduledTaskNotFound(task_id)
        updated = self.get(user_id, task_id)
        assert updated is not None
        return updated

    def delete(self, user_id: str, task_id: str) -> None:
        with self._lock, self._session() as s:
            s.execute(
                sa.delete(ScheduledTaskRunRow).where(
                    ScheduledTaskRunRow.task_id == task_id, ScheduledTaskRunRow.user_id == user_id
                )
            )
            result = s.execute(
                sa.delete(ScheduledTaskRow).where(
                    ScheduledTaskRow.id == task_id, ScheduledTaskRow.user_id == user_id
                )
            )
            s.commit()
            if db.rowcount(result) == 0:
                raise ScheduledTaskNotFound(task_id)

    def get(self, user_id: str, task_id: str) -> ScheduledTask | None:
        with self._session() as s:
            row = s.execute(
                sa.select(*_TASK_COLUMNS).where(
                    ScheduledTaskRow.id == task_id, ScheduledTaskRow.user_id == user_id
                )
            ).first()
        return None if row is None else _row_to_task(row)

    def list(self, user_id: str) -> list[ScheduledTask]:
        with self._session() as s:
            rows = s.execute(
                sa.select(*_TASK_COLUMNS)
                .where(ScheduledTaskRow.user_id == user_id)
                .order_by(ScheduledTaskRow.created_at.desc())
            ).all()
        return [_row_to_task(row) for row in rows]

    def list_due(self, now: datetime | None = None) -> list[ScheduledTask]:
        current = _iso(now or _now())
        with self._session() as s:
            rows = s.execute(
                sa.select(*_TASK_COLUMNS)
                .where(
                    ScheduledTaskRow.enabled.is_(True),
                    ScheduledTaskRow.next_run_at.is_not(None),
                    ScheduledTaskRow.next_run_at <= current,
                    sa.or_(
                        ScheduledTaskRow.expires_at.is_(None),
                        ScheduledTaskRow.expires_at > current,
                    ),
                )
                .order_by(ScheduledTaskRow.next_run_at.asc())
            ).all()
        return [_row_to_task(row) for row in rows]

    def claim_due(self, task_id: str, now: datetime | None = None) -> ScheduledTask | None:
        current = now or _now()
        current_iso = _iso(current)
        with self._lock, self._session() as s:
            row = s.execute(
                sa.select(*_TASK_COLUMNS).where(ScheduledTaskRow.id == task_id)
            ).first()
            if row is None:
                return None
            task = _row_to_task(row)
            next_run_at = compute_next_run(task.cron, task.timezone, current)
            result = s.execute(
                sa.update(ScheduledTaskRow)
                .where(
                    ScheduledTaskRow.id == task_id,
                    ScheduledTaskRow.enabled.is_(True),
                    ScheduledTaskRow.next_run_at.is_not(None),
                    ScheduledTaskRow.next_run_at <= current_iso,
                    sa.or_(
                        ScheduledTaskRow.expires_at.is_(None),
                        ScheduledTaskRow.expires_at > current_iso,
                    ),
                )
                .values(next_run_at=_iso(next_run_at), last_run_at=current_iso, updated_at=current_iso)
            )
            s.commit()
            if db.rowcount(result) == 0:
                return None
            claimed = s.execute(
                sa.select(*_TASK_COLUMNS).where(ScheduledTaskRow.id == task_id)
            ).first()
        return None if claimed is None else _row_to_task(claimed)

    def has_running_run(self, task_id: str) -> bool:
        with self._session() as s:
            row = s.execute(
                sa.select(sa.literal(1))
                .where(
                    ScheduledTaskRunRow.task_id == task_id,
                    ScheduledTaskRunRow.status == RUNNING_STATUS,
                    ScheduledTaskRunRow.finished_at.is_(None),
                )
                .limit(1)
            ).first()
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
        with self._lock, self._session() as s:
            s.execute(
                sa.insert(ScheduledTaskRunRow).values(
                    id=run_id,
                    task_id=task_id,
                    user_id=user_id,
                    session_id=session_id,
                    status=status,
                    error=truncated_error,
                    triggered_at=_iso(current),
                    finished_at=_iso(finish),
                )
            )
            s.commit()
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
        with self._lock, self._session() as s:
            result = s.execute(
                sa.update(ScheduledTaskRunRow)
                .where(ScheduledTaskRunRow.id == run_id, ScheduledTaskRunRow.user_id == user_id)
                .values(status=status, error=truncated_error, finished_at=_iso(finish))
            )
            s.commit()
            if db.rowcount(result) == 0:
                raise ScheduledTaskRunNotFound(run_id)
        run = self.get_run(user_id, run_id)
        assert run is not None
        return run

    @staticmethod
    def finish_run_in_transaction(
        conn: sa.Connection, user_id: str, run_id: str, *, status: str,
        error: str | None = None, finished_at: datetime | None = None,
    ) -> None:
        """Settle with the durable waiter on the exact caller-owned connection."""
        if status not in TERMINAL_RUN_STATUSES:
            raise ValueError(f"run status must be terminal: {status}")
        conn.execute(
            sa.update(ScheduledTaskRunRow)
            .where(ScheduledTaskRunRow.id == run_id,
                   ScheduledTaskRunRow.user_id == user_id,
                   ScheduledTaskRunRow.status == RUNNING_STATUS)
            .values(status=status, error=error[:ERROR_MAX_LENGTH] if error else None,
                    finished_at=_iso(finished_at or _now()))
        )

    def mark_running_interrupted(self, finished_at: datetime | None = None) -> int:
        finish = finished_at or _now()
        with self._lock, self._session() as s:
            statement = sa.update(ScheduledTaskRunRow).where(
                ScheduledTaskRunRow.status == RUNNING_STATUS,
                ScheduledTaskRunRow.finished_at.is_(None),
            )
            # Runner startup owns registered runs until their exact terminal
            # record arrives. Store-only callers may not have runner tables.
            if sa.inspect(s.connection()).has_table("session_run_waiters"):
                waiters = sa.table(
                    "session_run_waiters", sa.column("owner"), sa.column("session_id"),
                )
                statement = statement.where(~sa.exists(sa.select(1).where(
                    waiters.c.owner == sa.literal("scheduler:") + ScheduledTaskRunRow.id,
                    waiters.c.session_id == ScheduledTaskRunRow.session_id,
                )))
            result = s.execute(statement.values(status="interrupted", finished_at=_iso(finish)))
            s.commit()
        return db.rowcount(result)

    def get_run(self, user_id: str, run_id: str) -> ScheduledTaskRun | None:
        with self._session() as s:
            row = s.execute(
                sa.select(*_RUN_COLUMNS).where(
                    ScheduledTaskRunRow.id == run_id, ScheduledTaskRunRow.user_id == user_id
                )
            ).first()
        return None if row is None else _row_to_run(row)

    def list_runs(self, user_id: str, task_id: str) -> list[ScheduledTaskRun]:
        with self._session() as s:
            rows = s.execute(
                sa.select(*_RUN_COLUMNS)
                .where(ScheduledTaskRunRow.user_id == user_id, ScheduledTaskRunRow.task_id == task_id)
                .order_by(ScheduledTaskRunRow.triggered_at.desc())
            ).all()
        return [_row_to_run(row) for row in rows]
