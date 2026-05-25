"""REST routes for scheduled tasks."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Annotated, Any
from zoneinfo import ZoneInfo

from croniter import croniter
from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field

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
MAX_OCCURRENCES_PER_TASK = 500


class ScheduledTaskPublic(BaseModel):
    id: str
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


class ScheduledTaskRunPublic(BaseModel):
    id: str
    task_id: str
    session_id: str | None
    status: str
    error: str | None
    triggered_at: datetime
    finished_at: datetime | None


class ScheduledTaskCreateRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    prompt: str = Field(..., min_length=1)
    cron: str = Field(..., min_length=1, max_length=100)
    timezone: str = Field(DEFAULT_TIMEZONE, min_length=1, max_length=100)
    enabled: bool = True
    expires_at: datetime | None = None
    skip_confirmations: bool = False
    model: str | None = Field(None, max_length=200)


class ScheduledTaskUpdateRequest(BaseModel):
    title: Annotated[str, Field(default=None, min_length=1, max_length=200)]
    prompt: Annotated[str, Field(default=None, min_length=1)]
    cron: Annotated[str, Field(default=None, min_length=1, max_length=100)]
    timezone: Annotated[str, Field(default=None, min_length=1, max_length=100)]
    enabled: Annotated[bool, Field(default=None)]
    expires_at: datetime | None = None
    skip_confirmations: Annotated[bool, Field(default=None)]
    model: str | None = Field(None, max_length=200)


class ScheduledTaskCalendarItem(BaseModel):
    task_id: str
    title: str
    occurrences: list[datetime]


def _to_public(task: ScheduledTask) -> ScheduledTaskPublic:
    return ScheduledTaskPublic(
        id=task.id,
        title=task.title,
        prompt=task.prompt,
        cron=task.cron,
        timezone=task.timezone,
        enabled=task.enabled,
        expires_at=task.expires_at,
        skip_confirmations=task.skip_confirmations,
        model=task.model,
        next_run_at=task.next_run_at,
        last_run_at=task.last_run_at,
        created_at=task.created_at,
        updated_at=task.updated_at,
    )


def _run_to_public(run: ScheduledTaskRun) -> ScheduledTaskRunPublic:
    return ScheduledTaskRunPublic(
        id=run.id,
        task_id=run.task_id,
        session_id=run.session_id,
        status=run.status,
        error=run.error,
        triggered_at=run.triggered_at,
        finished_at=run.finished_at,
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
    if not task.enabled:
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


@router.get("", response_model=list[ScheduledTaskPublic])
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
) -> ScheduledTaskPublic:
    try:
        task = store.create(
            user_id,
            title=body.title,
            prompt=body.prompt,
            cron=body.cron,
            timezone_name=body.timezone,
            enabled=body.enabled,
            expires_at=body.expires_at,
            skip_confirmations=body.skip_confirmations,
            model=body.model,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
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
    user_id: str = Depends(deps.get_current_user_id),
    store: ScheduledTaskStore = Depends(deps.get_scheduled_task_store),
) -> list[ScheduledTaskRunPublic]:
    _task_or_404(store, user_id, task_id)
    return [_run_to_public(item) for item in store.list_runs(user_id, task_id)]
