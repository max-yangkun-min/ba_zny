"""LLM 请求 payload 日志存储——SQLAlchemy ORM，双 SQLite/PG。

写入自 #1132 hotfix 起保持关闭（见 ``host/llm/payload_log.py`` 的
``should_log = False``）：本次迁移只把 schema 搬到共享 engine/Alembic，
不复活写入（另立 issue 跟踪，见 docs/specs/260710-host-pg-migration/
04-payload日志与端口池.md §1）。per-session asyncio 队列+单 worker 基建
原样保留，供将来复活写入时直接复用。
"""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import sqlalchemy as sa

from .. import db
from ..db_models import LlmPayload, PayloadAnnotation as PayloadAnnotationRow

logger = logging.getLogger(__name__)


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
    source: str = "ui"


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
        self._queues: dict[str, asyncio.Queue[tuple[str, Any]]] = {}
        self._workers: dict[str, asyncio.Task[None]] = {}
        self._lock = asyncio.Lock()
        self._sessionmaker = db.get_sessionmaker(self._db_path)
        if db.is_sqlite(self._db_path):
            self._ensure_sqlite_legacy_columns()

    @classmethod
    def for_workspace(cls, workspace: Path) -> "PayloadLogStore":
        return cls(Path(workspace) / ".sessions.db")

    def _ensure_sqlite_legacy_columns(self) -> None:
        engine = db.get_engine(self._db_path)
        with engine.begin() as conn:
            cols = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(llm_payloads)")}
            for col, col_def in (
                ("source", "TEXT DEFAULT 'ui'"),
                ("prompt_tokens", "INTEGER"),
                ("completion_tokens", "INTEGER"),
                ("cached_tokens", "INTEGER"),
            ):
                if col not in cols:
                    conn.exec_driver_sql(f"ALTER TABLE llm_payloads ADD COLUMN {col} {col_def}")
            self._ensure_annotation_nullable(conn)

    def _ensure_annotation_nullable(self, conn: sa.Connection) -> None:
        """老库 anchor_offset/anchor_length 曾是 NOT NULL：SQLite 不支持
        ALTER COLUMN DROP NOT NULL，只能整表重建。新库（含本次 create_all）
        建出来就是 nullable，这里探测到没有 NOT NULL 残留就直接跳过。"""
        columns = conn.exec_driver_sql("PRAGMA table_info(payload_annotations)").fetchall()
        needs_migration = any(
            row[1] in {"anchor_offset", "anchor_length"} and row[3] for row in columns
        )
        if not needs_migration:
            return
        conn.exec_driver_sql("ALTER TABLE payload_annotations RENAME TO payload_annotations_old")
        conn.exec_driver_sql(
            """
            CREATE TABLE payload_annotations (
                id TEXT PRIMARY KEY,
                payload_id TEXT NOT NULL REFERENCES llm_payloads(id) ON DELETE CASCADE,
                session_id TEXT NOT NULL,
                message_index INTEGER,
                anchor_text TEXT NOT NULL,
                anchor_offset INTEGER,
                anchor_length INTEGER,
                comment TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        conn.exec_driver_sql(
            """
            INSERT INTO payload_annotations
            (id, payload_id, session_id, message_index, anchor_text,
             anchor_offset, anchor_length, comment, created_at, updated_at)
            SELECT id, payload_id, session_id, message_index, anchor_text,
                   anchor_offset, anchor_length, comment, created_at, updated_at
            FROM payload_annotations_old
            """
        )
        conn.exec_driver_sql("DROP TABLE payload_annotations_old")

    # ------------------------------------------------------------------
    # 写入队列（现关闭，见模块 docstring；基建原样保留）
    # ------------------------------------------------------------------

    async def enqueue(self, record: PayloadRecord) -> None:
        queue = await self._queue_for(record.session_id)
        await queue.put(("insert", record))

    async def enqueue_response(
        self,
        session_id: str,
        record_id: str,
        summary: PayloadResponseSummary | None,
        duration_ms: int | None,
        error: str | None = None,
    ) -> None:
        queue = await self._queue_for(session_id)
        await queue.put(("response", (record_id, summary, duration_ms, error)))

    async def purge_session(self, session_id: str) -> None:
        await asyncio.to_thread(self._purge_session_sync, session_id)

    async def close_session(self, session_id: str, timeout: float = 5.0) -> None:
        async with self._lock:
            queue = self._queues.pop(session_id, None)
            task = self._workers.pop(session_id, None)
        if queue is None or task is None:
            return
        try:
            await asyncio.wait_for(queue.join(), timeout=timeout)
        except TimeoutError:
            logger.warning("payload log session close timed out", extra={"session_id": session_id})
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    async def aclose(self, timeout: float = 5.0) -> None:
        async def _join_all() -> None:
            for queue in list(self._queues.values()):
                await queue.join()

        try:
            await asyncio.wait_for(_join_all(), timeout=timeout)
        except TimeoutError:
            logger.warning("payload log store close timed out")
        for task in list(self._workers.values()):
            task.cancel()
        for task in list(self._workers.values()):
            try:
                await task
            except asyncio.CancelledError:
                pass
        self._queues.clear()
        self._workers.clear()

    async def _queue_for(self, session_id: str) -> asyncio.Queue[tuple[str, Any]]:
        async with self._lock:
            queue = self._queues.get(session_id)
            if queue is None:
                queue = asyncio.Queue()
                self._queues[session_id] = queue
                self._workers[session_id] = asyncio.create_task(
                    self._worker(session_id, queue)
                )
            return queue

    async def _worker(
        self,
        session_id: str,
        queue: asyncio.Queue[tuple[str, Any]],
    ) -> None:
        del session_id
        while True:
            op, payload = await queue.get()
            try:
                await asyncio.to_thread(self._apply, op, payload)
            except Exception:
                logger.warning("payload log write failed", exc_info=True)
            finally:
                queue.task_done()

    # ------------------------------------------------------------------
    # 读取 / 标注（在用：payload 调试面板）
    # ------------------------------------------------------------------

    def list_payloads(self, session_id: str) -> list[dict[str, Any]]:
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
                    LlmPayload.chat_run_id,
                    LlmPayload.model,
                    LlmPayload.request_body_json,
                    LlmPayload.response_summary_json,
                    LlmPayload.started_at,
                    LlmPayload.finished_at,
                    LlmPayload.duration_ms,
                    LlmPayload.error,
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
                    LlmPayload.chat_run_id,
                    LlmPayload.seq,
                    LlmPayload.model,
                    LlmPayload.request_body_json,
                    LlmPayload.response_summary_json,
                    LlmPayload.started_at,
                    LlmPayload.finished_at,
                    LlmPayload.duration_ms,
                    LlmPayload.error,
                ).where(LlmPayload.session_id == session_id, LlmPayload.id == payload_id)
            ).first()
        if row is None:
            return None
        payload = self._payload_detail(row)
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

    # ------------------------------------------------------------------
    # 写入实现（现不会被调用，见模块 docstring；保留以便将来复活）
    # ------------------------------------------------------------------

    def _apply(self, op: str, payload: Any) -> None:
        if op == "insert":
            self._insert(payload)
        elif op == "response":
            record_id, summary, duration_ms, error = payload
            self._update_response(record_id, summary, duration_ms, error)

    def _insert(self, record: PayloadRecord) -> None:
        next_seq = (
            sa.select(sa.func.coalesce(sa.func.max(LlmPayload.seq), 0) + 1)
            .where(LlmPayload.session_id == record.session_id)
            .scalar_subquery()
        )
        with self._sessionmaker() as s:
            s.execute(
                sa.insert(LlmPayload).values(
                    id=record.id,
                    session_id=record.session_id,
                    chat_run_id=record.chat_run_id,
                    seq=next_seq,
                    model=record.model,
                    request_body_json=json.dumps(record.request_body, ensure_ascii=False),
                    started_at=record.started_at,
                    source=record.source,
                )
            )
            s.commit()

    def _update_response(
        self,
        record_id: str,
        summary: PayloadResponseSummary | None,
        duration_ms: int | None,
        error: str | None,
    ) -> None:
        summary_json = (
            None
            if summary is None
            else json.dumps(
                {
                    "finish_reason": summary.finish_reason,
                    "usage": summary.usage,
                    "content_len": summary.content_len,
                },
                ensure_ascii=False,
            )
        )
        prompt_tokens: int | None = None
        completion_tokens: int | None = None
        cached_tokens: int | None = None
        if summary and summary.usage:
            usage = summary.usage
            prompt_tokens = usage.get("prompt_tokens") if isinstance(usage.get("prompt_tokens"), int) else None
            completion_tokens = usage.get("completion_tokens") if isinstance(usage.get("completion_tokens"), int) else None
            cached_tokens = summary.cached_tokens
        with self._sessionmaker() as s:
            s.execute(
                sa.update(LlmPayload)
                .where(LlmPayload.id == record_id)
                .values(
                    response_summary_json=summary_json,
                    finished_at=_now_iso(),
                    duration_ms=duration_ms,
                    error=error,
                    prompt_tokens=prompt_tokens,
                    completion_tokens=completion_tokens,
                    cached_tokens=cached_tokens,
                )
            )
            s.commit()

    def _purge_session_sync(self, session_id: str) -> None:
        with self._sessionmaker() as s:
            s.execute(sa.delete(LlmPayload).where(LlmPayload.session_id == session_id))
            s.commit()

    # ------------------------------------------------------------------
    # 统计（缓存命中率图表）
    # ------------------------------------------------------------------

    def query_cache_stats(
        self,
        start: str,
        end: str,
        interval: str = "1h",
        source: str = "all",
    ) -> dict[str, Any]:
        """按时间桶聚合缓存命中率。原实现用 SQLite 的 ``strftime('%s', ...)``
        分桶（不可移植），改在 Python 侧算桶号——数据量小（时间窗内的请求数），
        全取无压力。"""
        interval_seconds = {"5m": 300, "1h": 3600, "1d": 86400}.get(interval, 3600)

        conditions: list[Any] = [
            LlmPayload.finished_at >= start,
            LlmPayload.finished_at < end,
            LlmPayload.error.is_(None),
        ]
        if source in ("ui", "sdk"):
            conditions.append(LlmPayload.source == source)

        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(
                    LlmPayload.finished_at,
                    LlmPayload.prompt_tokens,
                    LlmPayload.completion_tokens,
                    LlmPayload.cached_tokens,
                ).where(*conditions)
            ).all()

        base_time = datetime.fromisoformat(start).replace(tzinfo=timezone.utc)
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
        for bucket_idx in sorted(buckets):
            b = buckets[bucket_idx]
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
        request_body = json.loads(str(row[4]))
        response = json.loads(str(row[5])) if row[5] else {}
        return {
            "id": row[0],
            "seq": row[1],
            "chat_run_id": row[2],
            "model": row[3],
            "started_at": row[6],
            "finished_at": row[7],
            "duration_ms": row[8],
            "error": row[9],
            "message_count": len(request_body.get("messages") or []),
            "tools_count": len(request_body.get("tools") or []),
            "finish_reason": response.get("finish_reason"),
            "annotation_count": row[10],
        }

    @staticmethod
    def _payload_detail(row: Any) -> dict[str, Any]:
        return {
            "id": row[0],
            "session_id": row[1],
            "chat_run_id": row[2],
            "seq": row[3],
            "model": row[4],
            "request_body": json.loads(str(row[5])),
            "response_summary": json.loads(str(row[6])) if row[6] else None,
            "started_at": row[7],
            "finished_at": row[8],
            "duration_ms": row[9],
            "error": row[10],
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
