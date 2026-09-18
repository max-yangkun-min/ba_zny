from __future__ import annotations

# SQLAlchemy's classic Column declarations are intentionally runtime attributes;
# pyright otherwise treats every ORM field as a Column in query result objects.
# pyright: reportArgumentType=false, reportGeneralTypeIssues=false, reportAttributeAccessIssue=false

import json
from collections import Counter, defaultdict
from datetime import datetime, timezone
from functools import lru_cache, wraps
from inspect import signature
from typing import Any
from collections.abc import Iterable

import sqlalchemy as sa
from sqlalchemy.orm import defer, load_only
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from blade_agent.host.db_models import (
    OpsBatch,
    OpsFailureEvent,
    OpsIssue,
    OpsIssueSession,
    OpsSessionAnalysis,
    OpsSessionTag,
    OpsSettings,
    OpsTag,
    SessionRow,
)
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from .admin_env import _require_admin
from ._ops_cache import OpsResultCache

router = APIRouter(prefix="/api/admin/ops", tags=["admin-ops"])

@lru_cache(maxsize=8)
def _result_cache(store):
    return OpsResultCache()


def _result_revision(store) -> tuple:
    # All workers observe the same database revision. No shared cache writes or
    # new infrastructure are required; completed batches are immutable.
    with store._sessionmaker() as db:
        batches = tuple(db.execute(sa.select(OpsBatch.id, OpsBatch.finished_at)
            .where(OpsBatch.status == "completed").order_by(OpsBatch.id)).all())
        tags = tuple(db.execute(sa.select(OpsTag.id, OpsTag.name, OpsTag.type)
            .order_by(OpsTag.id)).all())
    return batches, tags


def _cached_result(func):
    params = signature(func)

    @wraps(func)
    def cached(*args, **kwargs):
        bound = params.bind(*args, **kwargs)
        bound.apply_defaults()
        key = (func.__name__, tuple((name, value) for name, value in bound.arguments.items() if name != "_"))
        store = _store()
        return _result_cache(store).get(key, lambda: _result_revision(store), lambda: func(*args, **kwargs))

    return cached


@router.get("/batches")
def batches(_: AuthenticatedUser = Depends(_require_admin)):
    with _store()._sessionmaker() as db:
        rows = db.scalars(sa.select(OpsBatch).options(defer(OpsBatch.result_yaml)).order_by(OpsBatch.started_at.desc()).limit(20)).all()
        return {"items": [{"id": b.id, "trigger_type": b.trigger_type, "started_at": b.started_at,
            "finished_at": b.finished_at, "status": b.status, "session_count": b.session_count,
            "error": b.error, "analysis_start": b.analysis_start, "analysis_end": b.analysis_end} for b in rows]}


def _store():
    return deps.get_operations_analytics_scheduler().store


def _range(
    start: str | None, end: str | None
) -> tuple[datetime | None, datetime | None]:
    def parse(value: str | None) -> datetime | None:
        if not value:
            return None
        try:
            result = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return result if result.tzinfo else result.replace(tzinfo=timezone.utc)
        except ValueError as exc:
            raise HTTPException(400, "时间范围必须是 ISO 8601") from exc

    return parse(start), parse(end)


def _json(value: str | None, default: Any) -> Any:
    try:
        result = json.loads(value or "")
        return result if isinstance(result, type(default)) else default
    except Exception:
        return default


def _session_dict(row: SessionRow) -> dict[str, Any]:
    return {
        "id": row.id,
        "title": (row.intent or "").strip()[:120],
        "user_id": "用户" if row.user_id else "未知用户",
        "created_at": row.created_at,
        "updated_at": row.updated_at,
    }

def _load_sessions(db, ids: Iterable[str]) -> dict[str, SessionRow]:
    # Bound IN parameters and avoid loading large session JSON fields.
    unique_ids = list(dict.fromkeys(ids))
    sessions = {}
    for offset in range(0, len(unique_ids), 500):
        rows = db.scalars(
            sa.select(SessionRow)
            .options(load_only(SessionRow.id, SessionRow.intent, SessionRow.user_id,
                               SessionRow.created_at, SessionRow.updated_at))
            .where(SessionRow.id.in_(unique_ids[offset:offset + 500]))
        ).all()
        sessions.update((row.id, row) for row in rows)
    return sessions


def _session_in_range(sessions: dict[str, SessionRow], session_id: str, lo: datetime | None, hi: datetime | None) -> bool:
    if lo is None and hi is None:
        return True
    row = sessions.get(session_id)
    if row is None:
        return False
    try:
        value = datetime.fromisoformat(str(row.created_at).replace("Z", "+00:00"))
    except ValueError:
        return False
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return (lo is None or value >= lo) and (hi is None or value <= hi)

def _batch_matches_range(batch: OpsBatch, lo: datetime | None, hi: datetime | None) -> bool:
    if lo is None and hi is None:
        return True
    start = datetime.fromisoformat(str(batch.analysis_start).replace("Z", "+00:00")) if batch.analysis_start else None
    end = datetime.fromisoformat(str(batch.analysis_end).replace("Z", "+00:00")) if batch.analysis_end else None
    if start is None and end is None:
        start = end = datetime.fromisoformat(str(batch.started_at).replace("Z", "+00:00"))
    return (hi is None or start is None or start <= hi) and (lo is None or end is None or end >= lo)


@_cached_result
def _coverage(batch_id: str, start: str | None, end: str | None):
    lo, hi = _range(start, end)
    with _store()._sessionmaker() as db:
        rows = db.execute(sa.select(OpsSessionAnalysis.session_id, OpsSessionAnalysis.inspected)
            .where(OpsSessionAnalysis.batch_id == batch_id)).all()
        sessions = _load_sessions(db, (r.session_id for r in rows)) if lo or hi else {}
        rows = [r for r in rows if _session_in_range(sessions, r.session_id, lo, hi)]
        return len(rows), sum(bool(r.inspected) for r in rows)


@router.get("/overview")
def overview(
    start: str | None = Query(None),
    end: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
):
    lo, hi = _range(start, end)
    store = _store()
    with store._sessionmaker() as db:
        batches = db.scalars(
            sa.select(OpsBatch).options(defer(OpsBatch.result_yaml)).order_by(OpsBatch.started_at.desc())
        ).all()
        if lo or hi:
            batches = [
                b
                for b in batches
                if _batch_matches_range(b, lo, hi)
            ]
        latest_run = batches[0] if batches else None
        latest = next((batch for batch in batches if batch.status == "completed"), None)
        settings = db.scalar(sa.select(OpsSettings).order_by(OpsSettings.id.asc()))
    total, inspected = _coverage(latest.id, start, end) if latest else (0, 0)
    return {
        "analyzed": bool(latest),
        "latest_run": None
        if not latest_run
        else {
            "id": latest_run.id,
            "status": latest_run.status,
            "error": latest_run.error,
        },
        "latest_batch": None
        if not latest
        else {
            "id": latest.id,
            "started_at": latest.started_at,
            "finished_at": latest.finished_at,
            "status": latest.status,
            "session_count": latest.session_count,
            "ba_version": latest.ba_version,
            "sandbox_version": latest.sandbox_version,
            "parse_error": latest.parse_error,
        },
        "coverage": {
            "analyzed_sessions": inspected,
            "total_sessions": total,
            "uninspected_note": "智能体只深挖了重要会话，其余仅做了初步归类"
            if latest and inspected < total
            else "",
        },
        "settings": {
            "auto_enabled": bool(settings and settings.auto_enabled),
            "run_at_utc": settings.run_at_utc if settings else "19:00",
        },
    }


@router.get("/tasks")
@_cached_result
def tasks(
    start: str | None = Query(None),
    end: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
):
    return _aggregate_labels("task", start, end)


@router.get("/capabilities")
@_cached_result
def capabilities(
    start: str | None = Query(None),
    end: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
):
    lo, hi = _range(start, end)
    counter: Counter[str] = Counter()
    sessions: dict[str, set[str]] = {}
    store = _store()
    with store._sessionmaker() as db:
        rows = db.scalars(
            sa.select(OpsSessionAnalysis)
            .join(OpsBatch, OpsBatch.id == OpsSessionAnalysis.batch_id)
            .where(OpsBatch.status == "completed")
        ).all()
        session_rows = _load_sessions(db, (r.session_id for r in rows)) if lo or hi else {}
        for row in rows:
            if not _session_in_range(session_rows, row.session_id, lo, hi):
                continue
            for capability in _json(row.capabilities_json, []):
                name = str(capability)
                session_set = sessions.setdefault(name, set())
                if row.session_id not in session_set:
                    counter[name] += 1
                    session_set.add(row.session_id)
    # Keep known low/zero-use platform capabilities visible.
    for name in ("mcp2cli", "langchain2cli"):
        counter.setdefault(name, 0)
        sessions.setdefault(name, set())
    return {
        "items": [
            {
                "name": n,
                "count": c,
                "session_count": len(sessions[n]),
                "name_status": "仅别名"
                if (
                    n.startswith("mcp2cli:")
                    or ("-" in n and len(n.rsplit("-", 1)[-1]) == 8)
                )
                else "已还原的名称",
            }
            for n, c in counter.most_common()
        ]
    }


def _drilldown(kind: str, name: str, start: str | None, end: str | None):
    lo, hi = _range(start, end)
    store = _store()
    ids: set[str] = set()
    with store._sessionmaker() as db:
        if kind == "task":
            ids = set(db.scalars(
                sa.select(OpsSessionTag.session_id)
                .join(OpsBatch, OpsBatch.id == OpsSessionTag.batch_id)
                .join(OpsTag, OpsTag.id == OpsSessionTag.tag_id)
                .where(OpsTag.type == "task", OpsTag.name == name, OpsBatch.status == "completed")
            ).all())
        else:
            rows = db.scalars(
                sa.select(OpsSessionAnalysis)
                .join(OpsBatch, OpsBatch.id == OpsSessionAnalysis.batch_id)
                .where(OpsBatch.status == "completed")
            ).all()
            ids = {
                str(row.session_id) for row in rows
                if name in [str(value) for value in _json(row.capabilities_json, [])]
            }
        session_rows = _load_sessions(db, sorted(ids))
        ids = {sid for sid in ids if _session_in_range(session_rows, sid, lo, hi)}
        return {"items": _session_list(session_rows, sorted(ids))}


@router.get("/tasks/{name}/sessions")
@_cached_result
def task_sessions(
    name: str,
    start: str | None = Query(None),
    end: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
):
    return _drilldown("task", name, start, end)


@router.get("/capabilities/{name}/sessions")
@_cached_result
def capability_sessions(
    name: str,
    start: str | None = Query(None),
    end: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
):
    return _drilldown("capability", name, start, end)


def _aggregate_labels(tag_type: str, start: str | None, end: str | None):
    lo, hi = _range(start, end)
    counter: Counter[str] = Counter()
    session_ids: dict[str, set[str]] = {}
    store = _store()
    with store._sessionmaker() as db:
        tags = {
            t.id: t
            for t in db.scalars(sa.select(OpsTag).where(OpsTag.type == tag_type)).all()
        }
        links = db.scalars(
            sa.select(OpsSessionTag).join(
                OpsBatch, OpsBatch.id == OpsSessionTag.batch_id
            ).join(OpsTag, OpsTag.id == OpsSessionTag.tag_id)
            .where(OpsBatch.status == "completed", OpsTag.type == tag_type)
        ).all()
        session_rows = _load_sessions(db, (link.session_id for link in links)) if lo or hi else {}
        for assoc in links:
            if not _session_in_range(session_rows, assoc.session_id, lo, hi):
                continue
            tag = tags.get(assoc.tag_id)
            if tag:
                ids = session_ids.setdefault(tag.name, set())
                if assoc.session_id not in ids:
                    counter[tag.name] += 1
                    ids.add(assoc.session_id)
    return {
        "items": [
            {"name": n, "count": c, "session_count": len(session_ids[n])}
            for n, c in counter.most_common()
        ]
    }


@router.get("/issues")
@_cached_result
def issues(
    start: str | None = Query(None),
    end: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
):
    lo, hi = _range(start, end)
    items = []
    store = _store()
    with store._sessionmaker() as db:
        issue_rows = db.execute(
            sa.select(OpsIssue, OpsTag)
            .join(OpsBatch, OpsBatch.id == OpsIssue.batch_id)
            .outerjoin(OpsTag, OpsTag.id == OpsIssue.tag_id)
            .where(OpsBatch.status == "completed")
            .order_by(OpsIssue.impact_count.desc())
        ).all()
        links = db.execute(
            sa.select(OpsIssueSession.issue_id, OpsIssueSession.session_id)
            .join(OpsIssue, OpsIssue.id == OpsIssueSession.issue_id)
            .join(OpsBatch, OpsBatch.id == OpsIssue.batch_id)
            .where(OpsBatch.status == "completed")
            .order_by(OpsIssueSession.issue_id, OpsIssueSession.session_id)
        ).all()
        session_rows = _load_sessions(db, (sid for _, sid in links))
        issue_sessions: dict[int, list[str]] = defaultdict(list)
        for issue_id, sid in links:
            if _session_in_range(session_rows, sid, lo, hi):
                issue_sessions[issue_id].append(sid)
        for issue, tag in issue_rows:
            ids = issue_sessions[issue.id]
            if not ids and (lo or hi):
                continue
            items.append(
                {
                    "id": issue.id,
                    "tag": tag.name if tag else None,
                    "description": issue.description,
                    "root_cause": issue.root_cause,
                    "verification": issue.verification,
                    "impact_count": issue.impact_count,
                    "sessions": _session_list(session_rows, ids),
                }
            )
    return {"items": items}


@router.get("/detours")
@_cached_result
def detours(
    start: str | None = Query(None),
    end: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
):
    lo, hi = _range(start, end)
    items = []
    store = _store()
    with store._sessionmaker() as db:
        rows = db.scalars(
            sa.select(OpsSessionAnalysis)
            .join(OpsBatch, OpsBatch.id == OpsSessionAnalysis.batch_id)
            .where(OpsSessionAnalysis.detour.is_(True), OpsBatch.status == "completed")
        ).all()
        session_rows = _load_sessions(db, (row.session_id for row in rows))
        for row in rows:
            if _session_in_range(session_rows, row.session_id, lo, hi):
                session = session_rows.get(row.session_id)
                if session:
                    items.append(
                        {
                            **_session_dict(session),
                            "stuck_at": row.stuck_at,
                            "batch_id": row.batch_id,
                        }
                    )
    return {"items": items}


@router.get("/issues/{issue_id}/failures")
@_cached_result
def issue_failures(issue_id: int, _: AuthenticatedUser = Depends(_require_admin)):
    store = _store()
    with store._sessionmaker() as db:
        issue = db.get(OpsIssue, issue_id)
        if not issue:
            raise HTTPException(404, "问题不存在")
        ids = db.scalars(
            sa.select(OpsIssueSession.session_id).where(
                OpsIssueSession.issue_id == issue_id
            )
        ).all()
        events = db.scalars(
            sa.select(OpsFailureEvent)
            .where(
                OpsFailureEvent.batch_id == issue.batch_id,
                OpsFailureEvent.session_id.in_(ids),
            )
            .order_by(OpsFailureEvent.occurred_at.asc())
        ).all()
        return {
            "items": [
                {
                    "id": e.id,
                    "session_id": e.session_id,
                    "occurred_at": e.occurred_at,
                    "command": e.command,
                    "exit_code": e.exit_code,
                    "error_summary": e.error_summary,
                }
                for e in events
            ]
        }


def _session_list(sessions: dict[str, SessionRow], ids: list[str]):
    return [_session_dict(row) for sid in ids if (row := sessions.get(sid))]


@router.get("/compare")
@_cached_result
def compare(
    start: str | None = Query(None),
    end: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
):
    lo, hi = _range(start, end)
    store = _store()
    with store._sessionmaker() as db:
        batches = db.scalars(
            sa.select(OpsBatch).options(defer(OpsBatch.result_yaml))
            .where(OpsBatch.status == "completed")
            .order_by(OpsBatch.started_at.asc())
        ).all()
        analysis_rows = db.scalars(
            sa.select(OpsSessionAnalysis)
            .join(OpsBatch, OpsBatch.id == OpsSessionAnalysis.batch_id)
            .where(OpsBatch.status == "completed")
        ).all()
        session_rows = _load_sessions(db, (r.session_id for r in analysis_rows)) if lo or hi else {}
        by_batch: dict[str, list[OpsSessionAnalysis]] = defaultdict(list)
        for row in analysis_rows:
            if _session_in_range(session_rows, row.session_id, lo, hi):
                by_batch[row.batch_id].append(row)
        failures = db.execute(
            sa.select(OpsFailureEvent.batch_id, OpsFailureEvent.session_id,
                      sa.func.count(OpsFailureEvent.id))
            .join(OpsBatch, OpsBatch.id == OpsFailureEvent.batch_id)
            .join(OpsSessionAnalysis, sa.and_(
                OpsSessionAnalysis.batch_id == OpsFailureEvent.batch_id,
                OpsSessionAnalysis.session_id == OpsFailureEvent.session_id,
            ))
            .where(OpsBatch.status == "completed")
            .group_by(OpsFailureEvent.batch_id, OpsFailureEvent.session_id)
        ).all()
        failure_counts: Counter[str] = Counter()
        failed_sessions: Counter[str] = Counter()
        for batch_id, sid, count in failures:
            if _session_in_range(session_rows, sid, lo, hi):
                failure_counts[batch_id] += count
                failed_sessions[batch_id] += 1
        result = []
        for batch in batches:
            rows = by_batch[batch.id]
            if not rows and (lo or hi):
                continue
            failure_count = failure_counts[batch.id]
            failed_session_count = failed_sessions[batch.id]
            result.append(
                {
                    "batch_id": batch.id,
                    "started_at": batch.started_at,
                    "analysis_start": batch.analysis_start,
                    "analysis_end": batch.analysis_end,
                    "ba_version": batch.ba_version,
                    "sandbox_version": batch.sandbox_version,
                    "session_count": len(rows),
                    "inspected": sum(bool(r.inspected) for r in rows),
                    "detours": sum(bool(r.detour) for r in rows),
                    "failure_count": int(failure_count),
                    "failed_session_count": int(failed_session_count),
                    "failure_rate": (
                        int(failed_session_count) / max(1, len(rows))
                    ),
                }
            )
        return {"items": result}


@router.get("/tags")
def list_tags(_: AuthenticatedUser = Depends(_require_admin)):
    with _store()._sessionmaker() as db:
        return {
            "items": [
                {
                    "id": t.id,
                    "name": t.name,
                    "type": t.type,
                    "description": t.description,
                    "source": t.source,
                }
                for t in db.scalars(sa.select(OpsTag).order_by(OpsTag.name)).all()
            ]
        }


class TagUpdate(BaseModel):
    name: str = Field(min_length=1)


class TagMerge(BaseModel):
    target_id: int


class SettingsUpdate(BaseModel):
    auto_enabled: bool
    run_at_utc: str


@router.patch("/tags/{tag_id}")
def rename_tag(
    tag_id: int, body: TagUpdate, _: AuthenticatedUser = Depends(_require_admin)
):
    with _store()._sessionmaker() as db:
        tag = db.get(OpsTag, tag_id)
        if not tag:
            raise HTTPException(404, "标签不存在")
        tag.name = body.name.strip()
        db.commit()
        return {"id": tag.id, "name": tag.name}


@router.post("/tags/{tag_id}/merge")
def merge_tag(
    tag_id: int, body: TagMerge, _: AuthenticatedUser = Depends(_require_admin)
):
    with _store()._sessionmaker() as db:
        source, target = db.get(OpsTag, tag_id), db.get(OpsTag, body.target_id)
        if not source or not target:
            raise HTTPException(404, "标签不存在")
        if source.id == target.id:
            raise HTTPException(400, "不能合并标签自身")
        if source.type != target.type:
            raise HTTPException(400, "不能合并不同类型的标签")
        db.execute(
            sa.update(OpsIssue)
            .where(OpsIssue.tag_id == source.id)
            .values(tag_id=target.id)
        )
        for link in db.scalars(
            sa.select(OpsSessionTag).where(OpsSessionTag.tag_id == source.id)
        ).all():
            if not db.get(OpsSessionTag, (link.batch_id, link.session_id, target.id)):
                db.add(
                    OpsSessionTag(
                        batch_id=link.batch_id,
                        session_id=link.session_id,
                        tag_id=target.id,
                    )
                )
        db.delete(source)
        db.commit()
        return {"merged": True}


@router.delete("/tags/{tag_id}")
def delete_tag(tag_id: int, _: AuthenticatedUser = Depends(_require_admin)):
    with _store()._sessionmaker() as db:
        tag = db.get(OpsTag, tag_id)
        if not tag:
            raise HTTPException(404, "标签不存在")
        db.delete(tag)
        db.commit()
        return {"deleted": True}


@router.get("/settings")
def get_settings(_: AuthenticatedUser = Depends(_require_admin)):
    row = _store().load_settings()
    return {
        "auto_enabled": bool(row.auto_enabled),
        "run_at_utc": row.run_at_utc,
        "run_at_beijing": _beijing_time(row.run_at_utc),
    }


@router.put("/settings")
def put_settings(body: SettingsUpdate, _: AuthenticatedUser = Depends(_require_admin)):
    try:
        row = _store().save_settings(
            auto_enabled=body.auto_enabled, run_at_utc=body.run_at_utc
        )
    except ValueError as exc:
        raise HTTPException(400, "运行时间格式应为 HH:MM") from exc
    return {
        "auto_enabled": bool(row.auto_enabled),
        "run_at_utc": row.run_at_utc,
        "run_at_beijing": _beijing_time(row.run_at_utc),
    }


def _beijing_time(value: str) -> str:
    hour, minute = (int(x) for x in value.split(":", 1))
    return f"{(hour + 8) % 24:02d}:{minute:02d}"


@router.post("/trigger", status_code=202)
async def trigger(
    start: str | None = Query(None), end: str | None = Query(None),
    auth: AuthenticatedUser = Depends(_require_admin),
):
    lo, hi = _range(start, end)
    if lo is not None and hi is not None and lo > hi:
        raise HTTPException(400, "开始时间不能晚于结束时间")
    batch_id = await deps.get_operations_analytics_scheduler().trigger(
        "manual", actor_user_id=auth.user_id, analysis_start=lo, analysis_end=hi
    )
    if batch_id is None:
        raise HTTPException(409, "已有分析批次正在运行")
    return {"batch_id": batch_id}
