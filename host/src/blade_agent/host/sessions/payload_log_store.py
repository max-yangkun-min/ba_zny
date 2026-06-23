"""SQLite store for captured LLM request payloads."""

from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from blade_agent.host.sqlite_utils import connect_sqlite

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
        self._ensure_schema()

    @classmethod
    def for_workspace(cls, workspace: Path) -> "PayloadLogStore":
        return cls(Path(workspace) / ".sessions.db")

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

    def list_payloads(self, session_id: str) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT p.id, p.seq, p.chat_run_id, p.model, p.request_body_json,
                       p.response_summary_json, p.started_at, p.finished_at,
                       p.duration_ms, p.error, COUNT(a.id)
                FROM llm_payloads p
                LEFT JOIN payload_annotations a ON a.payload_id = p.id
                WHERE p.session_id=?
                GROUP BY p.id
                ORDER BY p.seq
                """,
                (session_id,),
            ).fetchall()
        return [self._payload_summary(row) for row in rows]

    def get_payload(self, session_id: str, payload_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT id, session_id, chat_run_id, seq, model, request_body_json,
                       response_summary_json, started_at, finished_at, duration_ms, error
                FROM llm_payloads WHERE session_id=? AND id=?
                """,
                (session_id, payload_id),
            ).fetchone()
        if row is None:
            return None
        payload = self._payload_detail(row)
        payload["annotations"] = [
            self._annotation_to_dict(a) for a in self.list_annotations(payload_id)
        ]
        return payload

    def list_annotations(self, payload_id: str) -> list[PayloadAnnotation]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, payload_id, session_id, message_index, anchor_text,
                       anchor_offset, anchor_length, comment, created_at, updated_at
                FROM payload_annotations WHERE payload_id=? ORDER BY created_at
                """,
                (payload_id,),
            ).fetchall()
        return [PayloadAnnotation(*row) for row in rows]

    def list_session_annotations(self, session_id: str) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT a.id, a.payload_id, p.seq, a.anchor_text, a.comment, a.created_at
                FROM payload_annotations a
                JOIN llm_payloads p ON p.id = a.payload_id
                WHERE a.session_id=?
                ORDER BY p.seq, a.created_at
                """,
                (session_id,),
            ).fetchall()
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
        with self._connect() as conn:
            row = conn.execute(
                "SELECT session_id FROM llm_payloads WHERE id=?", (payload_id,)
            ).fetchone()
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
            conn.execute(
                """
                INSERT INTO payload_annotations
                (id, payload_id, session_id, message_index, anchor_text,
                 anchor_offset, anchor_length, comment, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    annotation.id,
                    annotation.payload_id,
                    annotation.session_id,
                    annotation.message_index,
                    annotation.anchor_text,
                    annotation.anchor_offset,
                    annotation.anchor_length,
                    annotation.comment,
                    annotation.created_at,
                    annotation.updated_at,
                ),
            )
            conn.commit()
            return annotation

    def update_annotation(
        self,
        payload_id: str,
        annotation_id: str,
        comment: str,
    ) -> PayloadAnnotation | None:
        now = _now_iso()
        with self._connect() as conn:
            cursor = conn.execute(
                """
                UPDATE payload_annotations SET comment=?, updated_at=?
                WHERE id=? AND payload_id=?
                """,
                (comment, now, annotation_id, payload_id),
            )
            conn.commit()
            if cursor.rowcount == 0:
                return None
        return next(
            (item for item in self.list_annotations(payload_id) if item.id == annotation_id),
            None,
        )

    def delete_annotation(self, payload_id: str, annotation_id: str) -> bool:
        with self._connect() as conn:
            cursor = conn.execute(
                "DELETE FROM payload_annotations WHERE id=? AND payload_id=?",
                (annotation_id, payload_id),
            )
            conn.commit()
            return cursor.rowcount > 0

    def _apply(self, op: str, payload: Any) -> None:
        if op == "insert":
            self._insert(payload)
        elif op == "response":
            record_id, summary, duration_ms, error = payload
            self._update_response(record_id, summary, duration_ms, error)

    def _insert(self, record: PayloadRecord) -> None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM llm_payloads WHERE session_id=?",
                (record.session_id,),
            ).fetchone()
            seq = int(row[0]) if row is not None else 1
            conn.execute(
                """
                INSERT INTO llm_payloads
                (id, session_id, chat_run_id, seq, model, request_body_json, started_at, source)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    record.id,
                    record.session_id,
                    record.chat_run_id,
                    seq,
                    record.model,
                    json.dumps(record.request_body, ensure_ascii=False),
                    record.started_at,
                    record.source,
                ),
            )
            conn.commit()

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
        with self._connect() as conn:
            conn.execute(
                """
                UPDATE llm_payloads
                SET response_summary_json=?, finished_at=?, duration_ms=?, error=?,
                    prompt_tokens=?, completion_tokens=?, cached_tokens=?
                WHERE id=?
                """,
                (summary_json, _now_iso(), duration_ms, error,
                 prompt_tokens, completion_tokens, cached_tokens, record_id),
            )
            conn.commit()

    def _purge_session_sync(self, session_id: str) -> None:
        with self._connect() as conn:
            conn.execute("DELETE FROM llm_payloads WHERE session_id=?", (session_id,))
            conn.commit()

    def _ensure_schema(self) -> None:
        with self._connect() as conn:
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS llm_payloads (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL,
                    chat_run_id TEXT,
                    seq INTEGER NOT NULL,
                    model TEXT NOT NULL,
                    request_body_json TEXT NOT NULL,
                    response_summary_json TEXT,
                    started_at TEXT NOT NULL,
                    finished_at TEXT,
                    duration_ms INTEGER,
                    error TEXT,
                    source TEXT DEFAULT 'ui',
                    prompt_tokens INTEGER,
                    completion_tokens INTEGER,
                    cached_tokens INTEGER
                )
                """
            )
            self._migrate_add_stats_columns(conn)
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_payloads_session "
                "ON llm_payloads(session_id, seq)"
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS payload_annotations (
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
            self._ensure_annotation_nullable(conn)
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_annotations_payload "
                "ON payload_annotations(payload_id)"
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_annotations_session "
                "ON payload_annotations(session_id)"
            )
            conn.commit()

    def _migrate_add_stats_columns(self, conn: sqlite3.Connection) -> None:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(llm_payloads)").fetchall()}
        for col, col_def in [
            ("source", "TEXT DEFAULT 'ui'"),
            ("prompt_tokens", "INTEGER"),
            ("completion_tokens", "INTEGER"),
            ("cached_tokens", "INTEGER"),
        ]:
            if col not in columns:
                conn.execute(f"ALTER TABLE llm_payloads ADD COLUMN {col} {col_def}")
        conn.commit()

    def query_cache_stats(
        self,
        start: str,
        end: str,
        interval: str = "1h",
        source: str = "all",
    ) -> dict[str, Any]:
        interval_seconds = {"5m": 300, "1h": 3600, "1d": 86400}.get(interval, 3600)
        source_clause = ""
        params: list[Any] = [start, end]
        if source in ("ui", "sdk"):
            source_clause = "AND source = ?"
            params.append(source)
        with self._connect() as conn:
            rows = conn.execute(
                f"""
                SELECT
                    CAST((strftime('%s', finished_at) - strftime('%s', ?)) / ? AS INTEGER) AS bucket,
                    COUNT(*) AS total_requests,
                    COALESCE(SUM(prompt_tokens), 0) AS total_prompt_tokens,
                    COALESCE(SUM(completion_tokens), 0) AS total_completion_tokens,
                    COALESCE(SUM(cached_tokens), 0) AS total_cached_tokens,
                    SUM(CASE WHEN cached_tokens IS NOT NULL THEN 1 ELSE 0 END) AS requests_with_cache,
                    COALESCE(SUM(CASE WHEN cached_tokens IS NOT NULL THEN prompt_tokens ELSE 0 END), 0) AS prompt_tokens_with_cache
                FROM llm_payloads
                WHERE finished_at >= ? AND finished_at < ?
                    AND error IS NULL
                    {source_clause}
                GROUP BY bucket
                ORDER BY bucket
                """,
                [start, interval_seconds, *params],
            ).fetchall()

        from datetime import datetime, timedelta, timezone
        base_time = datetime.fromisoformat(start).replace(tzinfo=timezone.utc)
        timeseries = []
        total_requests = 0
        total_prompt = 0
        total_completion = 0
        total_cached = 0
        total_prompt_with_cache = 0
        for row in rows:
            bucket_idx, req_count, pt, ct, cached, with_cache, pt_with_cache = row
            bucket_time = base_time + timedelta(seconds=bucket_idx * interval_seconds)
            cache_rate = (cached / pt_with_cache * 100) if pt_with_cache and with_cache else None
            timeseries.append({
                "time": bucket_time.isoformat(),
                "total_requests": req_count,
                "total_prompt_tokens": pt,
                "total_completion_tokens": ct,
                "total_cached_tokens": cached,
                "cache_hit_rate": round(cache_rate, 1) if cache_rate is not None else None,
            })
            total_requests += req_count
            total_prompt += pt
            total_completion += ct
            total_cached += cached
            total_prompt_with_cache += pt_with_cache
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

    def _ensure_annotation_nullable(self, conn: sqlite3.Connection) -> None:
        columns = conn.execute("PRAGMA table_info(payload_annotations)").fetchall()
        needs_migration = any(
            row[1] in {"anchor_offset", "anchor_length"} and row[3]
            for row in columns
        )
        if not needs_migration:
            return
        conn.execute("ALTER TABLE payload_annotations RENAME TO payload_annotations_old")
        conn.execute(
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
        conn.execute(
            """
            INSERT INTO payload_annotations
            (id, payload_id, session_id, message_index, anchor_text,
             anchor_offset, anchor_length, comment, created_at, updated_at)
            SELECT id, payload_id, session_id, message_index, anchor_text,
                   anchor_offset, anchor_length, comment, created_at, updated_at
            FROM payload_annotations_old
            """
        )
        conn.execute("DROP TABLE payload_annotations_old")

    def _connect(self) -> sqlite3.Connection:
        return connect_sqlite(
            self._db_path,
            check_same_thread=True,
            pragmas=("PRAGMA busy_timeout=5000", "PRAGMA foreign_keys=ON"),
        )

    @staticmethod
    def _payload_summary(row: tuple[Any, ...]) -> dict[str, Any]:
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
    def _payload_detail(row: tuple[Any, ...]) -> dict[str, Any]:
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
