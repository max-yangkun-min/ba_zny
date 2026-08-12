"""Public page-view collection and owner-only analytics queries."""

from __future__ import annotations

import asyncio
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from blade_agent.server.app_analytics_store import AnalyticsStore, AnalyticsValidationError
from blade_agent.server.deps import get_analytics_store, get_current_user_id

router = APIRouter(tags=["app-analytics"])
_MAX_BODY_BYTES = 32 * 1024


class AnalyticsPage(BaseModel):
    model_config = ConfigDict(extra="ignore")

    path: str = Field(default="/", max_length=512)
    title: str = Field(default="", max_length=200)


class AnalyticsEvent(BaseModel):
    model_config = ConfigDict(extra="ignore")

    app_id: str = Field(min_length=1, max_length=128)
    deployment_id: str | None = Field(default=None, max_length=128)
    event_id: str = Field(min_length=1, max_length=128)
    type: Literal["page_view"]
    occurred_at: str = Field(max_length=64)
    visitor_id: str = Field(min_length=1, max_length=256)
    page: AnalyticsPage = Field(default_factory=AnalyticsPage)


class AnalyticsBatch(BaseModel):
    model_config = ConfigDict(extra="ignore")

    schema_version: Literal["blade.app_runtime.event.v1"] = Field(alias="schema")
    events: list[AnalyticsEvent] = Field(min_length=1, max_length=20)


@router.post("/api/app-runtime/v1/events", include_in_schema=False)
async def ingest_events(
    request: Request,
    store: AnalyticsStore = Depends(get_analytics_store),
) -> dict[str, int]:
    if int(request.headers.get("content-length") or 0) > _MAX_BODY_BYTES:
        raise HTTPException(status_code=413, detail="analytics request is too large")
    body = await request.body()
    if len(body) > _MAX_BODY_BYTES:
        raise HTTPException(status_code=413, detail="analytics request is too large")
    try:
        batch = AnalyticsBatch.model_validate_json(body)
        return await asyncio.to_thread(
            store.ingest, [event.model_dump() for event in batch.events]
        )
    except AnalyticsValidationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="invalid analytics payload") from exc


@router.get("/api/published-apps/analytics")
def list_owned_analytics_apps(
    user_id: str = Depends(get_current_user_id),
    store: AnalyticsStore = Depends(get_analytics_store),
) -> dict[str, object]:
    return {"items": store.list_owned_apps(user_id)}


@router.get("/api/published-apps/{app_id}/analytics/summary")
def analytics_summary(
    app_id: str,
    user_id: str = Depends(get_current_user_id),
    store: AnalyticsStore = Depends(get_analytics_store),
) -> dict[str, object]:
    try:
        return store.summary(app_id, user_id)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except AnalyticsValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/api/published-apps/{app_id}/analytics/timeseries")
def analytics_timeseries(
    app_id: str,
    days: int = 7,
    user_id: str = Depends(get_current_user_id),
    store: AnalyticsStore = Depends(get_analytics_store),
) -> dict[str, object]:
    try:
        return store.timeseries(app_id, user_id, days=days)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except AnalyticsValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
