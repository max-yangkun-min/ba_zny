"""Observability routes for metrics, profiling status, and frontend telemetry."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from fastapi.responses import Response
from pydantic import BaseModel, Field

from blade_agent.server.observability import (
    METRICS_CONTENT_TYPE,
    observability_status,
    observe_frontend_event,
    render_prometheus_metrics,
)

from ..deps import get_current_user_id

router = APIRouter(tags=["observability"])


class FrontendTelemetryPayload(BaseModel):
    event: str = Field(min_length=1, max_length=64)
    latency_ms: float | None = Field(default=None, ge=0)


@router.get("/metrics", include_in_schema=False)
def get_metrics() -> Response:
    return Response(
        content=render_prometheus_metrics(),
        media_type=METRICS_CONTENT_TYPE,
    )


@router.get("/api/observability/status")
def get_observability_status(
    _user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    return observability_status()


@router.post("/api/observability/frontend")
def post_frontend_telemetry(
    payload: FrontendTelemetryPayload,
    _user_id: str = Depends(get_current_user_id),
) -> dict[str, bool]:
    observe_frontend_event(payload.event, payload.latency_ms)
    return {"ok": True}
