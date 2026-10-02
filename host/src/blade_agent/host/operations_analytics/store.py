# pyright: reportAttributeAccessIssue=false

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import sqlalchemy as sa
import yaml

from blade_agent.host import db
from blade_agent.host.db_models import (
    OpsBatch, OpsIssue, OpsIssueSession, OpsSessionAnalysis, OpsSessionTag,
    OpsSettings, OpsTag, OpsFailureEvent, SessionRow,
)

LEASE_KEY = "operations-analytics"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def _as_list(value: Any, field_name: str, errors: list[str]) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, list):
        return value
    errors.append(field_name)
    return [value] if isinstance(value, (str, int, float, bool)) else []


def _as_text(value: Any, field_name: str, errors: list[str], default: str = "") -> str:
    if value is None:
        return default
    if isinstance(value, str):
        return value
    errors.append(field_name)
    return str(value)


def _as_bool(value: Any, field_name: str, errors: list[str]) -> bool | None:
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    errors.append(field_name)
    if isinstance(value, str):
        if value.strip().lower() in {"true", "yes", "1"}:
            return True
        if value.strip().lower() in {"false", "no", "0"}:
            return False
    return None


@dataclass
class ParsedAnalysis:
    batch: dict[str, Any] = field(default_factory=dict)
    sessions: list[dict[str, Any]] = field(default_factory=list)
    new_tags: list[dict[str, Any]] = field(default_factory=list)
    issues: list[dict[str, Any]] = field(default_factory=list)
    overall: dict[str, Any] = field(default_factory=dict)
    errors: list[str] = field(default_factory=list)
    fatal_error: str | None = None


def parse_analysis_yaml(raw: str) -> ParsedAnalysis:
    """Parse the agent contract without allowing one malformed field to abort a batch."""
    result = ParsedAnalysis()
    try:
        document = yaml.safe_load(raw)
    except Exception as exc:  # yaml scanner/parser errors
        result.fatal_error = f"YAML 解析失败: {exc}"
        return result
    if not isinstance(document, dict):
        result.fatal_error = "YAML 根节点必须是对象"
        return result

    result.batch = document["批次"] if isinstance(document.get("批次"), dict) else {}
    if "批次" in document and not isinstance(document["批次"], dict):
        result.errors.append("批次")
    raw_sessions = document.get("会话", [])
    if not isinstance(raw_sessions, list):
        result.errors.append("会话")
        raw_sessions = []
    for index, item in enumerate(raw_sessions):
        if not isinstance(item, dict):
            result.errors.append(f"会话[{index}]")
            continue
        errors: list[str] = []
        inspected = _as_bool(item.get("已细看"), f"会话[{index}].已细看", errors)
        result.sessions.append({
            "id": _as_text(item.get("id"), f"会话[{index}].id", errors),
            "task_labels": _as_list(item.get("任务标签"), f"会话[{index}].任务标签", errors),
            "capabilities": _as_list(item.get("能力"), f"会话[{index}].能力", errors),
            "detour": _as_bool(item.get("绕弯"), f"会话[{index}].绕弯", errors),
            "stuck_at": _as_text(item.get("卡在"), f"会话[{index}].卡在", errors, default="") or None,
            "inspected": bool(inspected),
            "errors": errors,
        })
        result.errors.extend(errors)

    for key, target in (("新标签", result.new_tags), ("问题", result.issues)):
        values = document.get(key, [])
        if not isinstance(values, list):
            result.errors.append(key)
            continue
        for index, item in enumerate(values):
            if not isinstance(item, dict):
                result.errors.append(f"{key}[{index}]")
                continue
            target.append(item)
            if key == "新标签":
                if not isinstance(item.get("名称"), str):
                    result.errors.append(f"新标签[{index}].名称")
                if "描述" in item and not isinstance(item.get("描述"), str):
                    result.errors.append(f"新标签[{index}].描述")
            else:
                if "影响会话" in item and not isinstance(item.get("影响会话"), list):
                    result.errors.append(f"问题[{index}].影响会话")
                if "影响次数" in item and not isinstance(item.get("影响次数"), int):
                    result.errors.append(f"问题[{index}].影响次数")
    result.overall = document["整体"] if isinstance(document.get("整体"), dict) else {}
    return result


class OperationsAnalyticsStore:
    """Database store. Result rows are keyed by (batch_id, session_id), never session alone."""

    def __init__(self, db_path: Path, *, lease_seconds: int = 300) -> None:
        self.db_path = Path(db_path)
        self._sessionmaker = db.get_sessionmaker(self.db_path)
        self.lease_seconds = lease_seconds
        self._runner_waiters_present = False

    def _waiter_backed(self, session):
        # Runner schema can be prepared after this store is constructed. Cache
        # only its presence; standalone store users need no runner table. This
        # check is not on the heartbeat path.
        if not self._runner_waiters_present:
            self._runner_waiters_present = sa.inspect(session.connection()).has_table("session_run_waiters")
        if not self._runner_waiters_present:
            return sa.false()
        waiters = sa.table("session_run_waiters", sa.column("session_id"), sa.column("owner"))
        return sa.exists(sa.select(1).where(
            waiters.c.owner == sa.literal("analytics:") + OpsBatch.id,
            waiters.c.session_id == sa.literal("ops-analytics-") + OpsBatch.id,
        ))

    def acquire_batch(
        self, trigger_type: str, owner: str, *, now: datetime | None = None,
        ba_version: str | None = None, sandbox_version: str | None = None,
        analysis_start: datetime | None = None, analysis_end: datetime | None = None,
    ) -> OpsBatch | None:
        current = now or _now()
        started = _iso(current)
        with self._sessionmaker() as session:
            # The unique lease key makes the write itself the arbitration point.
            active = session.scalar(sa.select(OpsBatch).where(OpsBatch.lease_key == LEASE_KEY))
            if active is not None:
                expires = datetime.fromisoformat(str(active.lease_expires_at))
                if expires > current:
                    return None
                if session.scalar(sa.select(self._waiter_backed(session)).where(OpsBatch.id == active.id)):
                    # A timed-out lease does not prove the runner stopped. Keep
                    # exclusivity until its terminal settlement clears the key.
                    return None
                active.status = "interrupted"
                active.finished_at = started
                active.error = "租约过期，已由新实例接管"
                active.lease_key = None
            batch = OpsBatch(
                id=str(uuid.uuid4()), trigger_type=trigger_type, started_at=started,
                analysis_start=_iso(analysis_start) if analysis_start else None,
                analysis_end=_iso(analysis_end) if analysis_end else None,
                status="running", owner=owner, heartbeat_at=started,
                lease_expires_at=_iso(current + timedelta(seconds=self.lease_seconds)),
                lease_key=LEASE_KEY, ba_version=ba_version, sandbox_version=sandbox_version,
            )
            session.add(batch)
            try:
                session.commit()
            except sa.exc.IntegrityError:
                session.rollback()
                return None
            session.refresh(batch)
            return batch

    def heartbeat(self, batch_id: str, owner: str, *, now: datetime | None = None) -> bool:
        current = now or _now()
        with self._sessionmaker() as session:
            updated = session.execute(sa.update(OpsBatch).where(
                OpsBatch.id == batch_id, OpsBatch.owner == owner, OpsBatch.status == "running",
                OpsBatch.lease_key == LEASE_KEY, OpsBatch.lease_expires_at > _iso(current),
            ).values(heartbeat_at=_iso(current), lease_expires_at=_iso(current + timedelta(seconds=self.lease_seconds))))
            session.commit()
            return updated.rowcount == 1

    def release_lease(self, batch_id: str, owner: str, *, status: str = "completed", error: str | None = None) -> bool:
        with self._sessionmaker() as session:
            updated = session.execute(sa.update(OpsBatch).where(
                OpsBatch.id == batch_id, OpsBatch.owner == owner, OpsBatch.status == "running",
                ~self._waiter_backed(session),
            ).values(status=status, error=error, finished_at=_iso(_now()), lease_key=None))
            session.commit()
            return updated.rowcount == 1

    @staticmethod
    def finish_batch_in_transaction(
        conn: sa.Connection, batch_id: str, *, status: str,
        error: str | None = None,
    ) -> bool:
        """Keep batch state and waiter state in one database transaction."""
        result = conn.execute(sa.update(OpsBatch).where(
            OpsBatch.id == batch_id, OpsBatch.status == "running",
        ).values(status=status, error=error, finished_at=_iso(_now()), lease_key=None))
        return result.rowcount == 1

    def set_session_count(self, batch_id: str, count: int) -> None:
        with self._sessionmaker() as session:
            session.execute(sa.update(OpsBatch).where(OpsBatch.id == batch_id).values(session_count=max(0, count)))
            session.commit()

    def get_batch(self, batch_id: str) -> OpsBatch | None:
        with self._sessionmaker() as session:
            return session.get(OpsBatch, batch_id)

    def select_session_ids(self, *, trigger_type: str = "manual", since: datetime | None = None,
                           now: datetime | None = None, start: datetime | None = None,
                           end: datetime | None = None) -> list[str]:
        """Select stable (>5 minute) sessions; daily runs use the prior batch start."""
        current = now or _now()
        stable_before = _iso(current - timedelta(minutes=5))
        with self._sessionmaker() as session:
            rows = session.scalars(sa.select(SessionRow).where(SessionRow.created_at <= stable_before)).all()
            selected: list[str] = []
            for row in rows:
                try:
                    created = datetime.fromisoformat(str(row.created_at).replace("Z", "+00:00"))
                except ValueError:
                    continue
                if created.tzinfo is None:
                    created = created.replace(tzinfo=timezone.utc)
                if start and created < start:
                    continue
                if end and created > end:
                    continue
                if trigger_type == "daily" and since is not None:
                    if created <= since:
                        continue
                try:
                    created = datetime.fromisoformat(str(row.created_at).replace("Z", "+00:00"))
                    updated = datetime.fromisoformat(str(row.updated_at).replace("Z", "+00:00"))
                    if created.tzinfo is None:
                        created = created.replace(tzinfo=timezone.utc)
                    if updated.tzinfo is None:
                        updated = updated.replace(tzinfo=timezone.utc)
                    if updated - created < timedelta(minutes=5):
                        continue
                except ValueError:
                    continue
                selected.append(str(row.id))
            return selected

    def latest_successful_batch(self) -> OpsBatch | None:
        with self._sessionmaker() as session:
            return session.scalar(sa.select(OpsBatch).where(OpsBatch.status == "completed").order_by(OpsBatch.started_at.desc()).limit(1))

    def existing_tags(self) -> list[dict[str, str]]:
        """Return the current tag vocabulary for the analyst workspace."""
        with self._sessionmaker() as session:
            rows = session.scalars(sa.select(OpsTag).order_by(OpsTag.name.asc())).all()
            return [
                {"名称": str(row.name), "类型": str(row.type), "描述": str(row.description)}
                for row in rows
            ]

    def record_failure_events(self, batch_id: str, events: list[dict[str, Any]]) -> int:
        """Persist heuristic facts without assigning a semantic failure category."""
        with self._sessionmaker() as session:
            session.execute(sa.delete(OpsFailureEvent).where(OpsFailureEvent.batch_id == batch_id))
            rows: list[OpsFailureEvent] = []
            for event in events:
                sid = str(event.get("session_id") or event.get("会话") or "").strip()
                if not sid:
                    continue
                exit_code = event.get("exit_code", event.get("退出码"))
                if not isinstance(exit_code, int):
                    exit_code = None
                rows.append(OpsFailureEvent(
                    batch_id=batch_id, session_id=sid,
                    occurred_at=str(event.get("occurred_at") or event.get("时间") or "") or None,
                    command=str(event.get("command") or event.get("命令") or ""),
                    exit_code=exit_code,
                    error_summary=str(event.get("error_summary") or event.get("错误摘要") or ""),
                ))
            session.add_all(rows)
            session.commit()
            return len(rows)

    def recover_owner(self, owner: str, *, now: datetime | None = None) -> int:
        """Fence abandoned leases; only unsubmitted batches settle immediately."""
        with self._sessionmaker() as session:
            waiter_backed = self._waiter_backed(session)
            current = _iso(now or _now())
            session.execute(sa.update(OpsBatch).where(
                OpsBatch.owner == owner, OpsBatch.status == "running", waiter_backed,
            ).values(lease_expires_at=current))
            result = session.execute(sa.update(OpsBatch).where(
                OpsBatch.owner == owner, OpsBatch.status == "running", ~waiter_backed,
            ).values(status="interrupted", finished_at=current, error="服务重启恢复", lease_key=None))
            session.commit()
            return int(result.rowcount or 0)

    def ingest_yaml(self, batch_id: str, raw: str, *, source_path: Path | None = None, connection: sa.Connection | None = None) -> ParsedAnalysis:
        parsed = parse_analysis_yaml(raw)
        # An externally owned transaction is never committed or rolled back here.
        session_scope = (sa.orm.Session(bind=connection, join_transaction_mode="rollback_only")
                         if connection is not None else self._sessionmaker())
        with session_scope as session:
            batch = session.get(OpsBatch, batch_id)
            if batch is None:
                raise KeyError(batch_id)
            batch.result_yaml = raw  # retain even when parsing fails
            batch.parse_error = parsed.fatal_error or ("字段类型错误: " + ", ".join(parsed.errors) if parsed.errors else None)
            if parsed.fatal_error:
                session.flush() if connection is not None else session.commit()
                return parsed
            # A submitted file may be retried. Clear this batch's projection
            # first so the retry is idempotent (other batches remain intact).
            issue_ids = sa.select(OpsIssue.id).where(OpsIssue.batch_id == batch_id)
            session.execute(sa.delete(OpsIssueSession).where(OpsIssueSession.issue_id.in_(issue_ids)))
            session.execute(sa.delete(OpsIssue).where(OpsIssue.batch_id == batch_id))
            session.execute(sa.delete(OpsSessionTag).where(OpsSessionTag.batch_id == batch_id))
            session.execute(sa.delete(OpsSessionAnalysis).where(OpsSessionAnalysis.batch_id == batch_id))
            for item in parsed.sessions:
                sid = item["id"]
                if not sid:
                    continue
                session.merge(OpsSessionAnalysis(
                    batch_id=batch_id, session_id=sid,
                    task_labels_json=json.dumps(item["task_labels"], ensure_ascii=False),
                    capabilities_json=json.dumps(item["capabilities"], ensure_ascii=False),
                    detour=item["detour"], stuck_at=item["stuck_at"], inspected=item["inspected"],
                    issue_fields_json=json.dumps({"errors": item["errors"]}, ensure_ascii=False),
                ))
                seen_labels: set[str] = set()
                for label in item["task_labels"]:
                    if isinstance(label, str) and label.strip():
                        label = label.strip()
                        if label in seen_labels:
                            continue
                        seen_labels.add(label)
                        tag = self._get_or_create_tag(session, label, "task", "agent")
                        session.add(OpsSessionTag(batch_id=batch_id, session_id=sid, tag_id=tag.id))
            for item in parsed.new_tags:
                name = item.get("名称")
                if isinstance(name, str) and name.strip():
                    self._get_or_create_tag(session, name.strip(), str(item.get("类型") or "问题"), "agent", str(item.get("描述") or ""))
            for item in parsed.issues:
                name = item.get("标签")
                tag = self._get_or_create_tag(session, name.strip(), "问题", "agent") if isinstance(name, str) and name.strip() else None
                issue = OpsIssue(batch_id=batch_id, tag_id=tag.id if tag else None,
                    description=str(item.get("描述") or ""), root_cause=str(item.get("根因") or ""),
                    verification=str(item.get("验证") or ""), impact_count=int(item.get("影响次数") or 0) if str(item.get("影响次数") or "0").lstrip("-").isdigit() else 0)
                session.add(issue)
                session.flush()
                ids = item.get("影响会话", [])
                if isinstance(ids, list):
                    session.add_all(OpsIssueSession(issue_id=issue.id, session_id=str(s)) for s in ids if s)
            session.flush() if connection is not None else session.commit()
        return parsed

    @staticmethod
    def _get_or_create_tag(session: sa.orm.Session, name: str, tag_type: str, source: str, description: str = "") -> OpsTag:
        tag = session.scalar(sa.select(OpsTag).where(OpsTag.name == name))
        if tag is None:
            tag = OpsTag(name=name, type=tag_type, source=source, description=description)
            session.add(tag)
            session.flush()
        elif description and not tag.description:
            tag.description = description
        return tag

    def load_settings(self) -> OpsSettings:
        with self._sessionmaker() as session:
            row = session.scalar(sa.select(OpsSettings).order_by(OpsSettings.id.asc()))
            if row is None:
                row = OpsSettings(id=1, auto_enabled=False, run_at_utc="19:00")
                session.add(row)
                session.commit()
                session.refresh(row)
            return row

    def save_settings(self, *, auto_enabled: bool, run_at_utc: str) -> OpsSettings:
        datetime.strptime(run_at_utc, "%H:%M")
        with self._sessionmaker() as session:
            row = session.scalar(sa.select(OpsSettings).order_by(OpsSettings.id.asc()))
            if row is None:
                row = OpsSettings(id=1, auto_enabled=auto_enabled, run_at_utc=run_at_utc)
                session.add(row)
            else:
                row.auto_enabled, row.run_at_utc = auto_enabled, run_at_utc
            session.commit()
            session.refresh(row)
            return row
