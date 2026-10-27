"""LLM 调试请求快照与调用指标存储——SQLAlchemy ORM，双 SQLite/PG。"""

from __future__ import annotations

import json
import logging
import math
import uuid
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import sqlalchemy as sa

from .. import db
from .._async_io import run_async_cancellation_safe, run_sync_cancellation_safe
from ._payload_bodies import PayloadBodyStore
from ..db_models import (
    LlmCallMetric,
    LlmPayload,
    PayloadAnnotation as PayloadAnnotationRow,
    SessionRow,
)

logger = logging.getLogger(__name__)

METRICS_RETENTION_DAYS = 30

def _trace_field(raw: Any, key: str) -> Any:
    if not raw:
        return None
    try:
        trace = json.loads(str(raw))
    except json.JSONDecodeError:
        return None
    return trace.get(key) if isinstance(trace, dict) else None


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass(frozen=True, slots=True)
class PayloadRecord:
    id: str
    session_id: str
    chat_run_id: str | None
    model: str
    request_body: dict[str, Any]
    started_at: str
    finished_at: str | None = None
    stream_duration_ms: int | None = None
    loop_name: str = "root"
    request_url: str | None = None
    source: str = "ui"
    # 方言来源、生效开关与本次自愈修复，供管理员排查"为什么是这个请求体"。
    decision_trace: dict[str, Any] | None = None


@dataclass(frozen=True, slots=True)
class PayloadResponseSummary:
    finish_reason: str | None = None
    usage: dict[str, Any] | None = None
    content_len: int = 0
    cached_tokens: int | None = None


@dataclass(frozen=True, slots=True)
class PayloadAnnotation:
    id: str
    payload_id: str
    session_id: str
    message_index: int | None
    anchor_text: str
    anchor_offset: int | None
    anchor_length: int | None
    comment: str
    created_at: str
    updated_at: str


class PayloadLogStore:
    def __init__(self, db_path: Path) -> None:
        self._db_path = Path(db_path)
        self._sessionmaker = db.get_sessionmaker(self._db_path)
        self._bodies = PayloadBodyStore.for_workspace(self._db_path.parent)
        self._transport: Any = None

    def set_transport(self, transport: Any) -> None:
        """Server composition supplies the shared Go observation owner."""
        self._transport = transport

    @classmethod
    def for_workspace(cls, workspace: Path) -> "PayloadLogStore":
        return cls(Path(workspace) / ".sessions.db")

    async def enqueue_completed(
        self, record: PayloadRecord, summary: PayloadResponseSummary | None,
        duration_ms: int | None, error: str | None = None,
    ) -> None:
        def submit() -> Any:
            payload = asdict(record)
            payload.update(response=asdict(summary) if summary is not None else None,
                           duration_ms=duration_ms, error=error)
            return self._transport.request_sync("payloads/completed", payload, timeout=0.5)
        if self._transport is None:
            raise RuntimeError("Go payload transport is not configured")
        # Provider bodies can be large; serialization and HTTP both stay off-loop.
        await run_sync_cancellation_safe(submit)

    async def _control(self, operation: str, session_id: str, **values: Any) -> dict[str, Any]:
        if self._transport is None:
            raise RuntimeError("Go payload transport is not configured")
        return await run_async_cancellation_safe(self._transport.request(
            "payloads/" + operation, {"session_id": session_id, **values}, timeout=None,
        ))

    async def purge_session(self, session_id: str) -> None:
        await self._control("purge", session_id)

    async def purge_snapshots(self, session_id: str) -> None:
        await self._control("purge-snapshots", session_id)

    async def purge_snapshots_if_stale(self, session_id: str, cutoff: str) -> bool:
        return (await self._control("purge-stale", session_id, cutoff=cutoff))["purged"]

    async def purge_metrics_before(self, cutoff: str) -> None:
        await self._control("purge-metrics", "", cutoff=cutoff)

    async def close_session(self, session_id: str) -> None:
        await self._control("flush", session_id)

    async def aclose(self, timeout: float = 5.0) -> None:
        """The injected transport and accepted writes belong to the Go service."""
        return None

    def list_payloads(
        self,
        session_id: str,
        *,
        include_body_counts: bool = True,
    ) -> list[dict[str, Any]]:
        message_count = (
            LlmPayload.message_count
            if include_body_counts
            else sa.null().label("message_count")
        )
        tools_count = (
            LlmPayload.tools_count
            if include_body_counts
            else sa.null().label("tools_count")
        )
        annotation_count = (
            sa.select(sa.func.count(PayloadAnnotationRow.id))
            .where(PayloadAnnotationRow.payload_id == LlmPayload.id)
            .correlate(LlmPayload)
            .scalar_subquery()
        )
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(
                    LlmPayload.id,
                    LlmPayload.seq,
                    LlmPayload.loop_name,
                    LlmPayload.chat_run_id,
                    LlmPayload.model,
                    message_count,
                    tools_count,
                    LlmPayload.response_summary_json,
                    LlmPayload.started_at,
                    LlmPayload.finished_at,
                    LlmPayload.duration_ms,
                    LlmPayload.error,
                    LlmPayload.request_url,
                    LlmPayload.decision_trace_json,
                    annotation_count,
                )
                .where(LlmPayload.session_id == session_id)
                .order_by(LlmPayload.seq)
            ).all()
        return [self._payload_summary(row) for row in rows]

    def session_id_for_payload(self, payload_id: str) -> str | None:
        """反查某个 payload 归属的 session_id（鉴权路由用：先知道归属会话才能
        校验调用者是不是会话所有者）。"""
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(LlmPayload.session_id).where(LlmPayload.id == payload_id)
            ).first()
        return str(row[0]) if row is not None else None

    def get_payload(self, session_id: str, payload_id: str) -> dict[str, Any] | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(
                    LlmPayload.id,
                    LlmPayload.session_id,
                    LlmPayload.loop_name,
                    LlmPayload.chat_run_id,
                    LlmPayload.seq,
                    LlmPayload.model,
                    LlmPayload.request_body_json,
                    LlmPayload.response_summary_json,
                    LlmPayload.started_at,
                    LlmPayload.finished_at,
                    LlmPayload.duration_ms,
                    LlmPayload.error,
                    LlmPayload.request_url,
                    LlmPayload.decision_trace_json,
                ).where(LlmPayload.session_id == session_id, LlmPayload.id == payload_id)
            ).first()
        if row is None:
            return None
        body = self._bodies.read(session_id, payload_id)
        if body is None and row[6] is not None:
            try:
                legacy = json.loads(str(row[6]))
            except ValueError:
                legacy = None
            body = legacy if isinstance(legacy, dict) else None
        payload = self._payload_detail(row, body)
        payload["annotations"] = [
            self._annotation_to_dict(a) for a in self.list_annotations(payload_id)
        ]
        return payload

    def list_annotations(self, payload_id: str) -> list[PayloadAnnotation]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(
                    PayloadAnnotationRow.id,
                    PayloadAnnotationRow.payload_id,
                    PayloadAnnotationRow.session_id,
                    PayloadAnnotationRow.message_index,
                    PayloadAnnotationRow.anchor_text,
                    PayloadAnnotationRow.anchor_offset,
                    PayloadAnnotationRow.anchor_length,
                    PayloadAnnotationRow.comment,
                    PayloadAnnotationRow.created_at,
                    PayloadAnnotationRow.updated_at,
                )
                .where(PayloadAnnotationRow.payload_id == payload_id)
                .order_by(PayloadAnnotationRow.created_at)
            ).all()
        return [PayloadAnnotation(*row) for row in rows]

    def list_session_annotations(self, session_id: str) -> list[dict[str, Any]]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(
                    PayloadAnnotationRow.id,
                    PayloadAnnotationRow.payload_id,
                    LlmPayload.seq,
                    PayloadAnnotationRow.anchor_text,
                    PayloadAnnotationRow.comment,
                    PayloadAnnotationRow.created_at,
                )
                .select_from(PayloadAnnotationRow)
                .join(LlmPayload, LlmPayload.id == PayloadAnnotationRow.payload_id)
                .where(PayloadAnnotationRow.session_id == session_id)
                .order_by(LlmPayload.seq, PayloadAnnotationRow.created_at)
            ).all()
        return [
            {
                "id": row[0],
                "payload_id": row[1],
                "payload_seq": row[2],
                "anchor_text": row[3],
                "comment": row[4],
                "created_at": row[5],
            }
            for row in rows
        ]

    def create_annotation(
        self,
        payload_id: str,
        *,
        message_index: int | None = None,
        anchor_text: str,
        anchor_offset: int | None = None,
        anchor_length: int | None = None,
        comment: str,
    ) -> PayloadAnnotation | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(LlmPayload.session_id).where(LlmPayload.id == payload_id)
            ).first()
            if row is None:
                return None
            now = _now_iso()
            annotation = PayloadAnnotation(
                id=uuid.uuid4().hex,
                payload_id=payload_id,
                session_id=str(row[0]),
                message_index=message_index,
                anchor_text=anchor_text,
                anchor_offset=anchor_offset,
                anchor_length=anchor_length,
                comment=comment,
                created_at=now,
                updated_at=now,
            )
            s.execute(
                sa.insert(PayloadAnnotationRow).values(
                    id=annotation.id,
                    payload_id=annotation.payload_id,
                    session_id=annotation.session_id,
                    message_index=annotation.message_index,
                    anchor_text=annotation.anchor_text,
                    anchor_offset=annotation.anchor_offset,
                    anchor_length=annotation.anchor_length,
                    comment=annotation.comment,
                    created_at=annotation.created_at,
                    updated_at=annotation.updated_at,
                )
            )
            s.commit()
            return annotation

    def update_annotation(
        self,
        payload_id: str,
        annotation_id: str,
        comment: str,
    ) -> PayloadAnnotation | None:
        now = _now_iso()
        with self._sessionmaker() as s:
            result = s.execute(
                sa.update(PayloadAnnotationRow)
                .where(
                    PayloadAnnotationRow.id == annotation_id,
                    PayloadAnnotationRow.payload_id == payload_id,
                )
                .values(comment=comment, updated_at=now)
            )
            s.commit()
            if db.rowcount(result) == 0:
                return None
        return next(
            (item for item in self.list_annotations(payload_id) if item.id == annotation_id),
            None,
        )

    def delete_annotation(self, payload_id: str, annotation_id: str) -> bool:
        with self._sessionmaker() as s:
            result = s.execute(
                sa.delete(PayloadAnnotationRow).where(
                    PayloadAnnotationRow.id == annotation_id,
                    PayloadAnnotationRow.payload_id == payload_id,
                )
            )
            s.commit()
            return db.rowcount(result) > 0


    def query_cache_stats(
        self,
        start: str,
        end: str,
        interval: str = "1h",
        source: str = "all",
        user_id: str | None = None,
    ) -> dict[str, Any]:
        """按时间桶聚合缓存命中率。原实现用 SQLite 的 ``strftime('%s', ...)``
        分桶（不可移植），改在 Python 侧算桶号——数据量小（时间窗内的请求数），
        全取无压力。"""
        interval_seconds = {"5m": 300, "1h": 3600, "1d": 86400}.get(interval, 3600)

        conditions: list[Any] = [
            LlmCallMetric.finished_at >= start,
            LlmCallMetric.finished_at < end,
            LlmCallMetric.error.is_(None),
        ]
        if source in ("ui", "sdk"):
            conditions.append(LlmCallMetric.source == source)
        if user_id is not None:
            conditions.append(SessionRow.user_id == user_id)

        with self._sessionmaker() as s:
            query = sa.select(
                LlmCallMetric.finished_at,
                LlmCallMetric.prompt_tokens,
                LlmCallMetric.completion_tokens,
                LlmCallMetric.cached_tokens,
            )
            if user_id is not None:
                query = query.join(SessionRow, SessionRow.id == LlmCallMetric.session_id)
            rows = s.execute(query.where(*conditions)).all()

        base_time = datetime.fromisoformat(start)
        base_time = (
            base_time.replace(tzinfo=timezone.utc)
            if base_time.tzinfo is None
            else base_time.astimezone(timezone.utc)
        )
        buckets: dict[int, dict[str, int]] = {}
        for finished_at, prompt_tokens, completion_tokens, cached_tokens in rows:
            finished_dt = datetime.fromisoformat(str(finished_at))
            if finished_dt.tzinfo is None:
                finished_dt = finished_dt.replace(tzinfo=timezone.utc)
            bucket_idx = int((finished_dt - base_time).total_seconds() // interval_seconds)
            bucket = buckets.setdefault(
                bucket_idx,
                {
                    "total_requests": 0,
                    "total_prompt_tokens": 0,
                    "total_completion_tokens": 0,
                    "total_cached_tokens": 0,
                    "requests_with_cache": 0,
                    "prompt_tokens_with_cache": 0,
                },
            )
            bucket["total_requests"] += 1
            bucket["total_prompt_tokens"] += prompt_tokens or 0
            bucket["total_completion_tokens"] += completion_tokens or 0
            bucket["total_cached_tokens"] += cached_tokens or 0
            if cached_tokens is not None:
                bucket["requests_with_cache"] += 1
                bucket["prompt_tokens_with_cache"] += prompt_tokens or 0

        timeseries = []
        total_requests = 0
        total_prompt = 0
        total_completion = 0
        total_cached = 0
        total_prompt_with_cache = 0
        end_time = datetime.fromisoformat(end)
        end_time = (
            end_time.replace(tzinfo=timezone.utc)
            if end_time.tzinfo is None
            else end_time.astimezone(timezone.utc)
        )
        bucket_count = max(0, math.ceil((end_time - base_time).total_seconds() / interval_seconds))
        bucket_indices = (
            range(bucket_count) if buckets and bucket_count <= 2016 else sorted(buckets)
        )
        for bucket_idx in bucket_indices:
            b = buckets.get(bucket_idx) or {
                "total_requests": 0,
                "total_prompt_tokens": 0,
                "total_completion_tokens": 0,
                "total_cached_tokens": 0,
                "requests_with_cache": 0,
                "prompt_tokens_with_cache": 0,
            }
            bucket_time = base_time + timedelta(seconds=bucket_idx * interval_seconds)
            cache_rate = (
                b["total_cached_tokens"] / b["prompt_tokens_with_cache"] * 100
                if b["prompt_tokens_with_cache"] and b["requests_with_cache"]
                else None
            )
            timeseries.append({
                "time": bucket_time.isoformat(),
                "total_requests": b["total_requests"],
                "total_prompt_tokens": b["total_prompt_tokens"],
                "total_completion_tokens": b["total_completion_tokens"],
                "total_cached_tokens": b["total_cached_tokens"],
                "cache_hit_rate": round(cache_rate, 1) if cache_rate is not None else None,
            })
            total_requests += b["total_requests"]
            total_prompt += b["total_prompt_tokens"]
            total_completion += b["total_completion_tokens"]
            total_cached += b["total_cached_tokens"]
            total_prompt_with_cache += b["prompt_tokens_with_cache"]
        overall_rate = (total_cached / total_prompt_with_cache * 100) if total_prompt_with_cache else None
        return {
            "timeseries": timeseries,
            "summary": {
                "total_requests": total_requests,
                "total_prompt_tokens": total_prompt,
                "total_completion_tokens": total_completion,
                "total_cached_tokens": total_cached,
                "cache_hit_rate": round(overall_rate, 1) if overall_rate is not None else None,
            },
        }

    @staticmethod
    def _payload_summary(row: Any) -> dict[str, Any]:
        response = json.loads(str(row[7])) if row[7] else {}
        return {
            "id": row[0],
            "seq": row[1],
            "loop_name": row[2],
            "chat_run_id": row[3],
            "model": row[4],
            "started_at": row[8],
            "finished_at": row[9],
            "duration_ms": row[10],
            "error": row[11],
            "request_url": row[12],
            "message_count": row[5],
            "tools_count": row[6],
            "finish_reason": response.get("finish_reason"),
            "dialect": _trace_field(row[13], "dialect"),
            "repair_count": len(_trace_field(row[13], "repairs") or []),
            "annotation_count": row[14],
        }

    @staticmethod
    def _payload_detail(row: Any, body: dict[str, Any] | None) -> dict[str, Any]:
        return {
            "id": row[0],
            "session_id": row[1],
            "loop_name": row[2],
            "chat_run_id": row[3],
            "seq": row[4],
            "model": row[5],
            "request_body": body if body is not None else {},
            "response_summary": json.loads(str(row[7])) if row[7] else None,
            "started_at": row[8],
            "finished_at": row[9],
            "duration_ms": row[10],
            "error": row[11],
            "request_url": row[12],
            "decision_trace": json.loads(str(row[13])) if row[13] else None,
        }

    @staticmethod
    def _annotation_to_dict(annotation: PayloadAnnotation) -> dict[str, Any]:
        return {
            "id": annotation.id,
            "payload_id": annotation.payload_id,
            "session_id": annotation.session_id,
            "message_index": annotation.message_index,
            "anchor_text": annotation.anchor_text,
            "anchor_offset": annotation.anchor_offset,
            "anchor_length": annotation.anchor_length,
            "comment": annotation.comment,
            "created_at": annotation.created_at,
            "updated_at": annotation.updated_at,
        }
