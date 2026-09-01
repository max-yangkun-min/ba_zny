from __future__ import annotations

# SQLAlchemy's classic Column declarations are intentionally runtime attributes;
# pyright otherwise treats every ORM field as a Column in query result objects.
# pyright: reportArgumentType=false, reportGeneralTypeIssues=false, reportAttributeAccessIssue=false

import json
from collections import Counter
from datetime import datetime, timezone
from typing import Any

import sqlalchemy as sa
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

router = APIRouter(prefix="/api/admin/ops", tags=["admin-ops"])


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
        "title": row.intent,
        "user_id": row.user_id,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
    }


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
            sa.select(OpsBatch).order_by(OpsBatch.started_at.desc())
        ).all()
        if lo or hi:
            batches = [
                b
                for b in batches
                if (not lo or datetime.fromisoformat(b.started_at) >= lo)
                and (not hi or datetime.fromisoformat(b.started_at) <= hi)
            ]
        latest_run = batches[0] if batches else None
        latest = next((batch for batch in batches if batch.status == "completed"), None)
        settings = db.scalar(sa.select(OpsSettings).order_by(OpsSettings.id.asc()))
        inspected = 0
        total = 0
        if latest:
            rows = db.scalars(
                sa.select(OpsSessionAnalysis).where(
                    OpsSessionAnalysis.batch_id == latest.id
                )
            ).all()
            total, inspected = len(rows), sum(bool(r.inspected) for r in rows)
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
def tasks(
    start: str | None = Query(None),
    end: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
):
    return _aggregate_labels("task", start, end)


@router.get("/capabilities")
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
        batches = db.scalars(
            sa.select(OpsBatch).where(OpsBatch.status == "completed")
        ).all()
        for batch in batches:
            if (
                lo
                and datetime.fromisoformat(batch.started_at) < lo
                or hi
                and datetime.fromisoformat(batch.started_at) > hi
            ):
                continue
            for row in db.scalars(
                sa.select(OpsSessionAnalysis).where(
                    OpsSessionAnalysis.batch_id == batch.id
                )
            ).all():
                for capability in _json(row.capabilities_json, []):
                    name = str(capability)
                    session_set = sessions.setdefault(name, set())
                    if row.session_id not in session_set:
                        counter[name] += 1
                        session_set.add(row.session_id)
    # Keep known low/zero-use platform capabilities visible.
    for name in ("mcp2cli", "knowledge:kb_search", "langchain2cli"):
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
            links = db.execute(
                sa.select(OpsSessionTag, OpsBatch)
                .join(OpsBatch, OpsBatch.id == OpsSessionTag.batch_id)
                .join(OpsTag, OpsTag.id == OpsSessionTag.tag_id)
                .where(OpsTag.type == "task", OpsTag.name == name)
            ).all()
            ids = {
                link.session_id
                for link, batch in links
                if batch.status == "completed"
                and (not lo or datetime.fromisoformat(batch.started_at) >= lo)
                and (not hi or datetime.fromisoformat(batch.started_at) <= hi)
            }
        else:
            rows = db.execute(
                sa.select(OpsSessionAnalysis, OpsBatch)
                .join(OpsBatch, OpsBatch.id == OpsSessionAnalysis.batch_id)
                .where(OpsBatch.status == "completed")
            ).all()
            for row, batch in rows:
                if (
                    lo
                    and datetime.fromisoformat(batch.started_at) < lo
                    or hi
                    and datetime.fromisoformat(batch.started_at) > hi
                ):
                    continue
                if name in [str(value) for value in _json(row.capabilities_json, [])]:
                    ids.add(row.session_id)
        return {"items": _session_list(db, sorted(ids))}


@router.get("/tasks/{name}/sessions")
def task_sessions(
    name: str,
    start: str | None = Query(None),
    end: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
):
    return _drilldown("task", name, start, end)


@router.get("/capabilities/{name}/sessions")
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
        for link in db.execute(
            sa.select(OpsSessionTag, OpsBatch).join(
                OpsBatch, OpsBatch.id == OpsSessionTag.batch_id
            )
        ).all():
            assoc, batch = link
            if (
                batch.status != "completed"
                or lo
                and datetime.fromisoformat(batch.started_at) < lo
                or hi
                and datetime.fromisoformat(batch.started_at) > hi
            ):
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
def issues(
    start: str | None = Query(None),
    end: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
):
    lo, hi = _range(start, end)
    items = []
    store = _store()
    with store._sessionmaker() as db:
        for issue in db.scalars(
            sa.select(OpsIssue).order_by(OpsIssue.impact_count.desc())
        ).all():
            batch = db.get(OpsBatch, issue.batch_id)
            if (
                not batch
                or batch.status != "completed"
                or lo
                and datetime.fromisoformat(batch.started_at) < lo
                or hi
                and datetime.fromisoformat(batch.started_at) > hi
            ):
                continue
            tag = db.get(OpsTag, issue.tag_id) if issue.tag_id else None
            ids = [
                x
                for x in db.scalars(
                    sa.select(OpsIssueSession.session_id).where(
                        OpsIssueSession.issue_id == issue.id
                    )
                ).all()
            ]
            items.append(
                {
                    "id": issue.id,
                    "tag": tag.name if tag else None,
                    "description": issue.description,
                    "root_cause": issue.root_cause,
                    "verification": issue.verification,
                    "impact_count": issue.impact_count,
                    "sessions": _session_list(db, ids),
                }
            )
    return {"items": items}


@router.get("/detours")
def detours(
    start: str | None = Query(None),
    end: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
):
    lo, hi = _range(start, end)
    items = []
    store = _store()
    with store._sessionmaker() as db:
        rows = db.execute(
            sa.select(OpsSessionAnalysis, OpsBatch)
            .join(OpsBatch, OpsBatch.id == OpsSessionAnalysis.batch_id)
            .where(OpsSessionAnalysis.detour.is_(True))
        ).all()
        for row, batch in rows:
            if (
                batch.status == "completed"
                and (not lo or datetime.fromisoformat(batch.started_at) >= lo)
                and (not hi or datetime.fromisoformat(batch.started_at) <= hi)
            ):
                session = db.get(SessionRow, row.session_id)
                if session:
                    items.append(
                        {
                            **_session_dict(session),
                            "stuck_at": row.stuck_at,
                            "batch_id": batch.id,
                        }
                    )
    return {"items": items}


@router.get("/issues/{issue_id}/failures")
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


def _session_list(db, ids: list[str]):
    return [_session_dict(row) for sid in ids if (row := db.get(SessionRow, sid))]


@router.get("/compare")
def compare(
    start: str | None = Query(None),
    end: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
):
    lo, hi = _range(start, end)
    store = _store()
    with store._sessionmaker() as db:
        batches = db.scalars(
            sa.select(OpsBatch)
            .where(OpsBatch.status == "completed")
            .order_by(OpsBatch.started_at.asc())
        ).all()
        result = []
        for batch in batches:
            if (
                lo
                and datetime.fromisoformat(batch.started_at) < lo
                or hi
                and datetime.fromisoformat(batch.started_at) > hi
            ):
                continue
            rows = db.scalars(
                sa.select(OpsSessionAnalysis).where(
                    OpsSessionAnalysis.batch_id == batch.id
                )
            ).all()
            failure_count = (
                db.scalar(
                    sa.select(sa.func.count(OpsFailureEvent.id)).where(
                        OpsFailureEvent.batch_id == batch.id
                    )
                )
                or 0
            )
            failed_session_count = db.scalar(
                sa.select(sa.func.count(sa.distinct(OpsFailureEvent.session_id))).where(
                    OpsFailureEvent.batch_id == batch.id
                )
            ) or 0
            result.append(
                {
                    "batch_id": batch.id,
                    "started_at": batch.started_at,
                    "ba_version": batch.ba_version,
                    "sandbox_version": batch.sandbox_version,
                    "session_count": batch.session_count,
                    "inspected": sum(bool(r.inspected) for r in rows),
                    "detours": sum(bool(r.detour) for r in rows),
                    "failure_count": int(failure_count),
                    "failed_session_count": int(failed_session_count),
                    "failure_rate": (
                        int(failed_session_count) / max(1, int(batch.session_count or 0))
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
async def trigger(auth: AuthenticatedUser = Depends(_require_admin)):
    batch_id = await deps.get_operations_analytics_scheduler().trigger(
        "manual", actor_user_id=auth.user_id
    )
    if batch_id is None:
        raise HTTPException(409, "已有分析批次正在运行")
    return {"batch_id": batch_id}
