"""Scheduled task store — SQLAlchemy ORM 版，共用 server 平台库。"""

from __future__ import annotations

import json
import threading
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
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
    script: str | None
    description: str
    workdir: str
    binding_json: str | None
    deleted: bool
    last_run_status: str | None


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
    script_output: str
    exit_code: int | None
    script_error: str | None
    awakened: bool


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
    ScheduledTaskRow.script,
    ScheduledTaskRow.description,
    ScheduledTaskRow.workdir,
    ScheduledTaskRow.binding_json,
    ScheduledTaskRow.deleted,
    sa.select(ScheduledTaskRunRow.status).where(ScheduledTaskRunRow.task_id == ScheduledTaskRow.id)
    .order_by(ScheduledTaskRunRow.triggered_at.desc(), ScheduledTaskRunRow.id.desc()).limit(1)
    .correlate(ScheduledTaskRow).scalar_subquery(),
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
    ScheduledTaskRunRow.script_output,
    ScheduledTaskRunRow.exit_code,
    ScheduledTaskRunRow.script_error,
    ScheduledTaskRunRow.awakened,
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
        script=row[14], description=str(row[15]), workdir=str(row[16]),
        binding_json=row[17], deleted=bool(row[18]), last_run_status=row[19],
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
        script_output=str(row[8]), exit_code=row[9], script_error=row[10], awakened=bool(row[11]),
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


def validate_script(value: str) -> str:
    _validate_update_text("script", value)
    return value


def validate_workdir(value: str) -> str:
    cleaned = _validate_update_text("workdir", value)
    if not cleaned.startswith("/"):
        raise ValueError("工作目录必须是沙盒中的绝对路径")
    return cleaned


def validate_schedule(cron: str, timezone_name: str, now: datetime, expires_at: datetime) -> datetime:
    """Validate the actual occurrences during this task's remaining lifetime."""
    iterator = croniter(cron, now.astimezone(ZoneInfo(timezone_name)))
    first = iterator.get_next(datetime).astimezone(timezone.utc)
    if first >= expires_at:
        raise ValueError("七天有效期内没有执行时间，请调整安排")
    previous = first
    while previous < expires_at:
        upcoming = iterator.get_next(datetime).astimezone(timezone.utc)
        if upcoming >= expires_at:
            break
        if upcoming - previous < timedelta(minutes=30):
            raise ValueError("定时任务的最小执行间隔为30分钟")
        previous = upcoming
    return first


class ScheduledTaskStore:
    """Application wrapper for scheduled task tables."""

    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._lock = threading.Lock()
        self._sessionmaker = db.get_sessionmaker(db_path)

    def _session(self) -> Session:
        return self._sessionmaker()

    def create(
        self, user_id: str, *, title: str, script: str | None = None, prompt: str,
        cron: str, timezone_name: str = DEFAULT_TIMEZONE,
        description: str = "", workdir: str = "/root",
        binding: dict[str, Any] | None = None, task_id: str | None = None,
        now: datetime | None = None,
        model: str | None = None, skip_confirmations: bool = False,
    ) -> ScheduledTask:
        current = now or _now()
        expires_at = current + timedelta(days=7)
        cleaned_cron = validate_cron(cron)
        cleaned_timezone = validate_timezone(timezone_name)
        next_run_at = validate_schedule(cleaned_cron, cleaned_timezone, current, expires_at)
        values = {
            "id": task_id or uuid.uuid4().hex, "user_id": user_id,
            "title": _validate_update_text("title", title),
            "script": validate_script(script) if script is not None else None,
            "prompt": _validate_update_text("prompt", prompt),
            "description": description.strip(), "workdir": validate_workdir(workdir),
            "binding_json": json.dumps(binding, ensure_ascii=False) if binding else None,
            "cron": cleaned_cron, "timezone": cleaned_timezone, "enabled": True,
            "expires_at": _iso(expires_at), "skip_confirmations": skip_confirmations, "model": model,
            "next_run_at": _iso(next_run_at), "last_run_at": None,
            "created_at": _iso(current), "updated_at": _iso(current), "deleted": False,
        }
        with self._sessionmaker.begin() as session:
            session.execute(sa.insert(ScheduledTaskRow).values(**values))
        task = self.get(user_id, values["id"])
        assert task is not None
        return task

    def update(self, user_id: str, task_id: str, **fields: Any) -> ScheduledTask:
        current = fields.pop("now", _now())
        existing = self.get(user_id, task_id)
        if existing is None:
            raise ScheduledTaskNotFound(task_id)
        if existing.deleted:
            raise ValueError("已删除任务仅可查看历史，请重新创建")
        allowed = {"title", "description", "script", "prompt", "cron", "timezone", "enabled", "workdir", "renew"}
        if set(fields) - allowed:
            raise ValueError("unsupported task fields")
        values: dict[str, Any] = {}
        for key in ("title", "prompt"):
            if key in fields:
                values[key] = _validate_update_text(key, fields[key])
        if "script" in fields:
            values["script"] = validate_script(fields["script"])
        if "description" in fields:
            values["description"] = str(fields["description"]).strip()
        if "workdir" in fields:
            values["workdir"] = validate_workdir(fields["workdir"])
        if "cron" in fields:
            values["cron"] = validate_cron(fields["cron"])
        if "timezone" in fields:
            values["timezone"] = validate_timezone(fields["timezone"])
        enabled = _validate_update_bool("enabled", fields["enabled"]) if "enabled" in fields else existing.enabled
        renew = _validate_update_bool("renew", fields["renew"]) if "renew" in fields else False
        expiry = current + timedelta(days=7) if renew else existing.expires_at
        if renew:
            values["expires_at"] = _iso(expiry)
            enabled = True
        cron_value = values.get("cron", existing.cron)
        timezone_value = values.get("timezone", existing.timezone)
        schedule_changed = renew or bool(set(fields) & {"cron", "timezone", "enabled"})
        if schedule_changed and (enabled or "cron" in fields or "timezone" in fields):
            if expiry is not None and expiry <= current:
                raise ValueError("任务已到期，请明确续开七天")
            next_run = (validate_schedule(cron_value, timezone_value, current, expiry)
                        if expiry is not None else compute_next_run(cron_value, timezone_value, current))
        else:
            next_run = None
        values.update(enabled=enabled, updated_at=_iso(current))
        if schedule_changed:
            values["next_run_at"] = _iso(next_run) if enabled else None
        with self._sessionmaker.begin() as session:
            result = session.execute(sa.update(ScheduledTaskRow).where(
                ScheduledTaskRow.id == task_id, ScheduledTaskRow.user_id == user_id,
                ScheduledTaskRow.deleted.is_(False),
            ).values(**values))
            if db.rowcount(result) == 0:
                raise ScheduledTaskNotFound(task_id)
        updated = self.get(user_id, task_id)
        assert updated is not None
        return updated

    def delete(self, user_id: str, task_id: str) -> None:
        with self._sessionmaker.begin() as session:
            result = session.execute(sa.update(ScheduledTaskRow).where(
                ScheduledTaskRow.id == task_id, ScheduledTaskRow.user_id == user_id,
            ).values(deleted=True, enabled=False, next_run_at=None, updated_at=_iso(_now())))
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
                    ScheduledTaskRow.deleted.is_(False),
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
                    ScheduledTaskRow.deleted.is_(False),
                    ScheduledTaskRow.next_run_at.is_not(None),
                    ScheduledTaskRow.next_run_at == _iso(task.next_run_at),
                    ScheduledTaskRow.next_run_at <= current_iso,
                    sa.or_(
                        ScheduledTaskRow.expires_at.is_(None),
                        ScheduledTaskRow.expires_at > current_iso,
                    ),
                )
                .values(next_run_at=_iso(next_run_at) if task.expires_at is None or next_run_at < task.expires_at else None,
                        last_run_at=current_iso, updated_at=current_iso)
            )
            s.commit()
            if db.rowcount(result) == 0:
                return None
        return task

    def record_script(self, user_id: str, run_id: str, *, output: str,
                      exit_code: int | None, error: str | None) -> None:
        self._update_run(user_id, run_id, script_output=output, exit_code=exit_code,
                         script_error=error, awakened=exit_code != 0 or error is not None)

    def bind_session(self, user_id: str, run_id: str, session_id: str) -> None:
        self._update_run(user_id, run_id, session_id=session_id, awakened=True)

    def _update_run(self, user_id: str, run_id: str, **values: Any) -> None:
        with self._sessionmaker.begin() as session:
            result = session.execute(sa.update(ScheduledTaskRunRow).where(
                ScheduledTaskRunRow.id == run_id, ScheduledTaskRunRow.user_id == user_id,
            ).values(**values))
            if db.rowcount(result) == 0:
                raise ScheduledTaskRunNotFound(run_id)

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
                    status=status, script_output="", awakened=False,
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

    def get_run(self, user_id: str, run_id: str) -> ScheduledTaskRun | None:
        with self._session() as s:
            row = s.execute(
                sa.select(*_RUN_COLUMNS).where(
                    ScheduledTaskRunRow.id == run_id, ScheduledTaskRunRow.user_id == user_id
                )
            ).first()
        return None if row is None else _row_to_run(row)

    def list_runs(self, user_id: str, task_id: str, *, limit: int | None = None, offset: int = 0) -> list[ScheduledTaskRun]:
        with self._session() as s:
            query = (sa.select(*_RUN_COLUMNS)
                     .where(ScheduledTaskRunRow.user_id == user_id, ScheduledTaskRunRow.task_id == task_id)
                     .order_by(ScheduledTaskRunRow.triggered_at.desc(), ScheduledTaskRunRow.id.desc()))
            if limit is not None:
                query = query.limit(limit).offset(offset)
            rows = s.execute(query).all()
        return [_row_to_run(row) for row in rows]
