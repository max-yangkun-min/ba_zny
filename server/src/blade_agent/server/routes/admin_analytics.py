"""Read-only product analytics for administrators."""

from __future__ import annotations

import os
from datetime import date, timedelta

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from blade_agent.server.auth import AuthenticatedUser

from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/analytics", tags=["admin-analytics"])

_EVENTS = {
    "chat_run_started", "chat_run_completed", "followup_suggestions_shown",
    "followup_suggestion_adopted", "result_feedback_shown", "result_feedback_submitted",
    "final_artifacts_shown", "artifact_opened", "artifact_download_started",
    "artifact_download_succeeded", "factory_entry_opened", "factory_work_started",
    "factory_project_saved", "factory_project_opened", "factory_preview_reachable",
    "factory_preview_opened",
}


class AnalyticsPoint(BaseModel):
    day: str
    event: str
    surface: str = "unknown"
    count: int
    helpful_count: int = 0


class AnalyticsResponse(BaseModel):
    configured: bool
    days: int
    points: list[AnalyticsPoint] = []
    error: str | None = None


def _query_url(host: str, project_id: str) -> str:
    # PostHog Cloud uses a regional ingestion host (`us.i.posthog.com`) while
    # authenticated project queries are served from the app host (`us.posthog.com`).
    if host.endswith(".i.posthog.com"):
        host = host.replace(".i.posthog.com", ".posthog.com")
    return f"{host.rstrip('/')}/api/projects/{project_id}/query/"


@router.get("", response_model=AnalyticsResponse)
def read_analytics(
    days: int = Query(default=30, ge=1, le=90),
    _: AuthenticatedUser = Depends(_require_admin),
) -> AnalyticsResponse:
    """Return only aggregated allow-listed events; never expose event properties."""
    token = os.environ.get("POSTHOG_PERSONAL_API_KEY", "").strip()
    project_id = os.environ.get("POSTHOG_PROJECT_ID", "").strip()
    if not token or not project_id:
        return AnalyticsResponse(configured=False, days=days)
    host = os.environ.get("POSTHOG_HOST", "https://us.i.posthog.com").strip()
    if not host.startswith(("https://", "http://")):
        raise HTTPException(status_code=503, detail="埋点服务地址配置无效")
    since = date.today() - timedelta(days=days - 1)
    event_names = ", ".join(f"'{name}'" for name in sorted(_EVENTS))
    query = (
        "select toDate(timestamp) as day, event, "
        "if(isNull(properties.surface) OR properties.surface = '', 'unknown', properties.surface) as surface, "
        "count(distinct multiIf(event IN ('chat_run_started', 'chat_run_completed'), concat(toString(properties.session_id), ':', toString(properties.chat_run_id)), event IN ('result_feedback_shown', 'result_feedback_submitted'), concat(toString(properties.session_id), ':', toString(properties.assistant_entry_id)), concat(toString(timestamp), ':', toString(properties.assistant_entry_id), ':', toString(properties.artifact_index)))) as count, "
        "count(distinct if(event = 'result_feedback_submitted' AND toString(properties.helpful) = 'true', concat(toString(properties.session_id), ':', toString(properties.assistant_entry_id), ':', toString(properties.feedback_updated_at)), null)) as helpful_count from events "
        f"where timestamp >= toDateTime('{since.isoformat()} 00:00:00') and event in ({event_names}) "
        "and (event != 'chat_run_completed' OR toString(properties.status) = 'completed') "
        "group by day, event, surface order by day asc"
    )
    try:
        response = httpx.post(
            _query_url(host, project_id),
            headers={"Authorization": f"Bearer {token}"},
            json={"query": {"kind": "HogQLQuery", "query": query}},
            timeout=15,
        )
        response.raise_for_status()
        payload = response.json()
        columns = payload.get("columns", ["day", "event", "surface", "count"])
        points = []
        for row in payload.get("results", []):
            item = dict(zip(columns, row, strict=False))
            points.append(AnalyticsPoint(
                day=str(item.get("day", "")), event=str(item.get("event", "")),
                surface=str(item.get("surface", "unknown")), count=int(item.get("count", 0)),
                helpful_count=int(item.get("helpful_count", 0)),
            ))
        return AnalyticsResponse(configured=True, days=days, points=points)
    except (httpx.HTTPError, ValueError, TypeError) as exc:
        return AnalyticsResponse(configured=True, days=days, error=f"埋点数据暂时不可用：{exc}")
