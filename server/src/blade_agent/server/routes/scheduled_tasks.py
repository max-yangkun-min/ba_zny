"""REST routes for scheduled tasks."""

from __future__ import annotations

import shutil
import uuid

from datetime import datetime, timedelta, timezone
from typing import Annotated, Any
from zoneinfo import ZoneInfo

from croniter import croniter
from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, Field

from blade_agent.host import Engine
from blade_agent.server.scheduled_task_binding import capture_binding, context_root

from blade_agent.server import deps
from blade_agent.server.scheduled_tasks import (
    DEFAULT_TIMEZONE,
    ScheduledTask,
    ScheduledTaskNotFound,
    ScheduledTaskRun,
    ScheduledTaskStore,
    validate_cron,
    validate_timezone,
)

router = APIRouter(prefix="/api/scheduled-tasks", tags=["scheduled-tasks"])

MAX_CALENDAR_DAYS = 92
# A five-field cron runs at most once per minute; include both range endpoints.
MAX_OCCURRENCES_PER_TASK = MAX_CALENDAR_DAYS * 24 * 60 + 1


class ScheduledTaskSummary(BaseModel):
    id: str
    title: str
    cron: str
    timezone: str
    enabled: bool
    expires_at: datetime | None
    deleted: bool
    state: str
    task_url: str
    last_run_status: str | None
    next_run_at: datetime | None
    last_run_at: datetime | None
    created_at: datetime
    updated_at: datetime


class ScheduledTaskPublic(ScheduledTaskSummary):
    prompt: str
    script: str | None
    description: str
    workdir: str


class ScheduledTaskRunPublic(BaseModel):
    id: str
    task_id: str
    session_id: str | None
    status: str
    error: str | None
    triggered_at: datetime
    finished_at: datetime | None
    script_output: str | None
    exit_code: int | None
    script_error: str | None
    awakened: bool


class ScheduledTaskCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(..., min_length=1, max_length=200)
    description: str = ""
    script: str | None = Field(None, min_length=1)
    prompt: str = Field(..., min_length=1)
    cron: str = Field(..., min_length=1, max_length=100)
    timezone: str = Field(DEFAULT_TIMEZONE, min_length=1, max_length=100)
    workdir: str | None = None
    source_session_id: str = Field(..., min_length=1)


class ScheduledTaskUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Annotated[str, Field(default=None, min_length=1, max_length=200)]
    description: Annotated[str, Field(default=None)]
    script: Annotated[str, Field(default=None, min_length=1)]
    prompt: Annotated[str, Field(default=None, min_length=1)]
    cron: Annotated[str, Field(default=None, min_length=1, max_length=100)]
    timezone: Annotated[str, Field(default=None, min_length=1, max_length=100)]
    workdir: Annotated[str, Field(default=None, min_length=1)]
    enabled: Annotated[bool, Field(default=None)]


class ScheduledTaskCalendarItem(BaseModel):
    task_id: str
    title: str
    occurrences: list[datetime]


def _task_state(task: ScheduledTask) -> str:
    if task.deleted:
        return "deleted"
    if task.expires_at is not None and task.expires_at <= datetime.now(timezone.utc):
        return "expired"
    return "active" if task.enabled else "paused"


def _to_public(task: ScheduledTask) -> ScheduledTaskPublic:
    return ScheduledTaskPublic(
        id=task.id,
        title=task.title,
        prompt=task.prompt,
        cron=task.cron,
        timezone=task.timezone,
        enabled=task.enabled,
        expires_at=task.expires_at,
        script=task.script, description=task.description, workdir=task.workdir,
        deleted=task.deleted, state=_task_state(task), task_url=f"/tasks/scheduled/{task.id}", last_run_status=task.last_run_status,
        next_run_at=task.next_run_at if _task_state(task) == "active" else None,
        last_run_at=task.last_run_at,
        created_at=task.created_at,
        updated_at=task.updated_at,
    )


def _run_to_public(run: ScheduledTaskRun, *, include_output: bool = True) -> ScheduledTaskRunPublic:
    return ScheduledTaskRunPublic(
        id=run.id,
        task_id=run.task_id,
        session_id=run.session_id,
        status=run.status,
        error=run.error,
        triggered_at=run.triggered_at,
        finished_at=run.finished_at,
        script_output=run.script_output if include_output else None, exit_code=run.exit_code,
        script_error=run.script_error, awakened=run.awakened,
    )


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _not_found() -> HTTPException:
    return HTTPException(status_code=404, detail="scheduled task not found")


def _task_or_404(
    store: ScheduledTaskStore,
    user_id: str,
    task_id: str,
) -> ScheduledTask:
    task = store.get(user_id, task_id)
    if task is None:
        raise _not_found()
    return task


def _update_fields(body: ScheduledTaskUpdateRequest) -> dict[str, Any]:
    fields: dict[str, Any] = {}
    for name in body.model_fields_set:
        if name == "timezone":
            fields["timezone"] = body.timezone
        else:
            fields[name] = getattr(body, name)
    return fields


def _calendar_occurrences(
    task: ScheduledTask,
    *,
    start: datetime,
    end: datetime,
) -> list[datetime]:
    if not task.enabled or task.deleted:
        return []
    validate_cron(task.cron)
    timezone_name = validate_timezone(task.timezone)
    effective_start_utc = max(start, task.created_at)
    if effective_start_utc > end:
        return []
    if start < task.created_at:
        seed_utc = task.created_at
    else:
        seed_utc = effective_start_utc - timedelta(seconds=1)
    local_seed = seed_utc.astimezone(ZoneInfo(timezone_name))
    local_end = end.astimezone(ZoneInfo(timezone_name))
    iterator = croniter(task.cron, local_seed)
    occurrences: list[datetime] = []
    while True:
        next_local = iterator.get_next(datetime)
        if next_local > local_end:
            return occurrences
        next_utc = next_local.astimezone(timezone.utc)
        if task.expires_at is not None and next_utc >= task.expires_at:
            return occurrences
        occurrences.append(next_utc)
        if len(occurrences) > MAX_OCCURRENCES_PER_TASK:
            raise HTTPException(
                status_code=422,
                detail=f"calendar occurrences exceed {MAX_OCCURRENCES_PER_TASK} per task",
            )


@router.get("", response_model=list[ScheduledTaskSummary])
def list_scheduled_tasks(
    user_id: str = Depends(deps.get_current_user_id),
    store: ScheduledTaskStore = Depends(deps.get_scheduled_task_store),
) -> list[ScheduledTaskPublic]:
    return [_to_public(item) for item in store.list(user_id)]


@router.post(
    "",
    response_model=ScheduledTaskPublic,
    status_code=status.HTTP_201_CREATED,
)
def create_scheduled_task(
    body: ScheduledTaskCreateRequest,
    user_id: str = Depends(deps.get_current_user_id),
    store: ScheduledTaskStore = Depends(deps.get_scheduled_task_store),
    engine: Engine = Depends(deps.get_engine),
) -> ScheduledTaskPublic:
    task_id = uuid.uuid4().hex
    try:
        binding, source_workdir = capture_binding(engine, user_id, body.source_session_id, task_id)
        task = store.create(
            user_id, task_id=task_id, title=body.title, script=body.script,
            description=body.description, prompt=body.prompt, cron=body.cron,
            timezone_name=body.timezone, workdir=body.workdir or source_workdir, binding=binding,
        )
    except ValueError as exc:
        shutil.rmtree(context_root(engine, task_id), ignore_errors=True)
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception:
        shutil.rmtree(context_root(engine, task_id), ignore_errors=True)
        raise
    return _to_public(task)


@router.get("/calendar", response_model=list[ScheduledTaskCalendarItem])
def get_scheduled_task_calendar(
    from_: datetime = Query(..., alias="from"),
    to: datetime = Query(...),
    user_id: str = Depends(deps.get_current_user_id),
    store: ScheduledTaskStore = Depends(deps.get_scheduled_task_store),
) -> list[ScheduledTaskCalendarItem]:
    start = _as_utc(from_)
    end = _as_utc(to)
    if end < start:
        raise HTTPException(status_code=422, detail="calendar to must be after from")
    if end - start > timedelta(days=MAX_CALENDAR_DAYS):
        raise HTTPException(
            status_code=422,
            detail=f"calendar range must not exceed {MAX_CALENDAR_DAYS} days",
        )
    return [
        ScheduledTaskCalendarItem(
            task_id=task.id,
            title=task.title,
            occurrences=_calendar_occurrences(task, start=start, end=end),
        )
        for task in store.list(user_id)
    ]


@router.get("/{task_id}", response_model=ScheduledTaskPublic)
def get_scheduled_task(
    task_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: ScheduledTaskStore = Depends(deps.get_scheduled_task_store),
) -> ScheduledTaskPublic:
    return _to_public(_task_or_404(store, user_id, task_id))


@router.patch("/{task_id}", response_model=ScheduledTaskPublic)
def update_scheduled_task(
    task_id: str,
    body: ScheduledTaskUpdateRequest,
    user_id: str = Depends(deps.get_current_user_id),
    store: ScheduledTaskStore = Depends(deps.get_scheduled_task_store),
) -> ScheduledTaskPublic:
    try:
        task = store.update(user_id, task_id, **_update_fields(body))
    except ScheduledTaskNotFound as exc:
        raise _not_found() from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _to_public(task)


@router.delete("/{task_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_scheduled_task(
    task_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: ScheduledTaskStore = Depends(deps.get_scheduled_task_store),
) -> None:
    try:
        store.delete(user_id, task_id)
    except ScheduledTaskNotFound as exc:
        raise _not_found() from exc


@router.post("/{task_id}/start", response_model=ScheduledTaskPublic)
def start_scheduled_task(
    task_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: ScheduledTaskStore = Depends(deps.get_scheduled_task_store),
) -> ScheduledTaskPublic:
    try:
        return _to_public(store.update(user_id, task_id, enabled=True))
    except ScheduledTaskNotFound as exc:
        raise _not_found() from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/{task_id}/renew", response_model=ScheduledTaskPublic)
def renew_scheduled_task(
    task_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: ScheduledTaskStore = Depends(deps.get_scheduled_task_store),
) -> ScheduledTaskPublic:
    try:
        return _to_public(store.update(user_id, task_id, renew=True))
    except ScheduledTaskNotFound as exc:
        raise _not_found() from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/{task_id}/stop", response_model=ScheduledTaskPublic)
def stop_scheduled_task(
    task_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: ScheduledTaskStore = Depends(deps.get_scheduled_task_store),
) -> ScheduledTaskPublic:
    try:
        return _to_public(store.update(user_id, task_id, enabled=False))
    except ScheduledTaskNotFound as exc:
        raise _not_found() from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/{task_id}/runs", response_model=list[ScheduledTaskRunPublic])
def list_scheduled_task_runs(
    task_id: str,
    limit: int = Query(default=10, ge=1, le=10),
    offset: int = Query(default=0, ge=0),
    run_id: str | None = Query(default=None),
    user_id: str = Depends(deps.get_current_user_id),
    store: ScheduledTaskStore = Depends(deps.get_scheduled_task_store),
) -> list[ScheduledTaskRunPublic]:
    _task_or_404(store, user_id, task_id)
    if run_id is not None:
        run = store.get_run(user_id, run_id)
        if run is None or run.task_id != task_id:
            raise _not_found()
        return [_run_to_public(run)]
    return [_run_to_public(item, include_output=False) for item in store.list_runs(user_id, task_id, limit=limit, offset=offset)]
