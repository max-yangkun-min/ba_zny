"""LLM 调试请求快照与调用指标存储——SQLAlchemy ORM，双 SQLite/PG。"""

from __future__ import annotations

from blade_agent.host.llm_usage import token_count
from blade_agent.host.worker_roles import prepare_once

import asyncio
import hashlib
import json
import logging
import math
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from sqlalchemy.dialects import sqlite as sqlite_dialect
from sqlalchemy.schema import CreateTable

from .. import db
from ._payload_bodies import PayloadBodyStore
from ..db_models import (
    LlmCallMetric,
    LlmPayload,
    PayloadAnnotation as PayloadAnnotationRow,
    SessionRow,
)

logger = logging.getLogger(__name__)

METRICS_RETENTION_DAYS = 30

# 老 SQLite 库的 llm_payloads.request_body_json 曾是 NOT NULL，而正文现在一律写
# NULL；SQLite 不支持 ALTER COLUMN DROP NOT NULL，只能整表重建。重建用的列清单和
# 建表 DDL 直接从当前模型派生，避免与 db_models.LlmPayload 分叉。
_LLM_PAYLOAD_COLUMNS = tuple(column.name for column in LlmPayload.__table__.columns)


def _llm_payloads_rebuild_ddl() -> str:
    table = LlmPayload.__table__.to_metadata(sa.MetaData(), name="llm_payloads_new")
    return str(CreateTable(table).compile(dialect=sqlite_dialect.dialect()))


def _body_counts(body: dict[str, Any] | None) -> tuple[int | None, int | None]:
    """列表视图要的两个整数。在写入时算一次，省得读的时候把正文全捞回来解析。"""
    if not isinstance(body, dict):
        return None, None
    messages = body.get("messages")
    tools = body.get("tools")
    return (
        len(messages) if isinstance(messages, (list, tuple)) else 0,
        len(tools) if isinstance(tools, (list, tuple)) else 0,
    )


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
    def __init__(
        self,
        db_path: Path,
        *,
        worker_idle_timeout_s: float = 60.0,
    ) -> None:
        self._db_path = Path(db_path)
        self._worker_idle_timeout_s = worker_idle_timeout_s
        self._queues: dict[str, asyncio.Queue[tuple[str, Any]]] = {}
        self._workers: dict[str, asyncio.Task[None]] = {}
        self._drain_tasks: dict[str, asyncio.Task[None]] = {}
        self._blocked_sessions: set[str] = set()
        self._block_counts: dict[str, int] = {}
        self._lock = asyncio.Lock()
        self._sessionmaker = db.get_sessionmaker(self._db_path)
        # db_path 恒为 <workspace>/.sessions.db，配了 PG 时也一样——正文始终落在
        # workspace 旁边，不跟着数据库后端走。
        self._bodies = PayloadBodyStore.for_workspace(self._db_path.parent)
        if db.is_sqlite(self._db_path):
            prepare_once(
                workspace_root=self._db_path.parent,
                key="llm-payload-schema-v1",
                prepare=self._ensure_sqlite_legacy_columns,
                fingerprint_of=self._sqlite_schema_fingerprint,
            )

    @classmethod
    def for_workspace(cls, workspace: Path) -> "PayloadLogStore":
        return cls(Path(workspace) / ".sessions.db")

    def _sqlite_schema_fingerprint(self) -> str:
        # A restored/replaced database must not reuse a stale ready marker.
        with db.get_engine(self._db_path).connect() as conn:
            rows = conn.exec_driver_sql(
                "SELECT name, sql FROM sqlite_master WHERE tbl_name IN "
                "('llm_payloads', 'llm_call_metrics', 'payload_annotations') ORDER BY name"
            ).fetchall()
        return hashlib.sha256(repr([tuple(row) for row in rows]).encode()).hexdigest()

    def _ensure_sqlite_legacy_columns(self) -> None:
        engine = db.get_engine(self._db_path)
        self._rebuild_llm_payloads_nullable_body(engine)
        with engine.begin() as conn:
            cols = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(llm_payloads)")}
            for col, col_def in (
                ("source", "TEXT DEFAULT 'ui'"),
                ("prompt_tokens", "INTEGER"),
                ("completion_tokens", "INTEGER"),
                ("cached_tokens", "INTEGER"),
                ("loop_name", "TEXT NOT NULL DEFAULT 'root'"),
                ("request_url", "TEXT"),
                ("decision_trace_json", "TEXT"),
                ("message_count", "INTEGER"),
                ("tools_count", "INTEGER"),
            ):
                if col not in cols:
                    conn.exec_driver_sql(f"ALTER TABLE llm_payloads ADD COLUMN {col} {col_def}")
            metric_cols = {
                row[1] for row in conn.exec_driver_sql("PRAGMA table_info(llm_call_metrics)")
            }
            if "node_id" not in metric_cols:
                conn.exec_driver_sql("ALTER TABLE llm_call_metrics ADD COLUMN node_id TEXT")
            if "stream_duration_ms" not in metric_cols:
                conn.exec_driver_sql("ALTER TABLE llm_call_metrics ADD COLUMN stream_duration_ms INTEGER")
            # 缓存统计最初直接查询 llm_payloads。拆出 append-only 指标表时，
            # SQLite 只创建了空表，老版本重启升级后曲线因此从零开始。必须在下面把
            # llm_payloads 收敛成每个 agent 一份快照之前回填，才能保住所有旧调用。
            # 限定到指标留存窗，避免定期清理过的老指标在后续重启时重新出现。
            cutoff = (
                datetime.now(timezone.utc) - timedelta(days=METRICS_RETENTION_DAYS)
            ).isoformat()
            result = conn.exec_driver_sql(
                """
                INSERT OR IGNORE INTO llm_call_metrics
                (id, session_id, loop_name, chat_run_id, model, source,
                 finished_at, duration_ms, error, prompt_tokens,
                 completion_tokens, cached_tokens)
                SELECT id, session_id, loop_name, chat_run_id, model,
                       COALESCE(source, 'ui'), finished_at, duration_ms, error,
                       prompt_tokens, completion_tokens, cached_tokens
                FROM llm_payloads
                WHERE finished_at IS NOT NULL AND finished_at >= ?
                """,
                (cutoff,),
            )
            if result.rowcount:
                logger.info("backfilled %d legacy LLM call metrics", result.rowcount)
            conn.exec_driver_sql(
                """
                DELETE FROM llm_payloads AS old
                WHERE EXISTS (
                    SELECT 1 FROM llm_payloads AS newer
                    WHERE newer.session_id = old.session_id
                      AND newer.loop_name = old.loop_name
                      AND (
                          newer.seq > old.seq
                          OR (newer.seq = old.seq AND newer.id > old.id)
                      )
                )
                """
            )
            conn.exec_driver_sql(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_payloads_session_loop "
                "ON llm_payloads(session_id, loop_name)"
            )
            self._ensure_annotation_nullable(conn)

    def _rebuild_llm_payloads_nullable_body(self, engine: sa.Engine) -> None:
        """老库的 ``llm_payloads.request_body_json`` 曾是 NOT NULL，而正文现在一律
        写 NULL。SQLite 不支持 ALTER COLUMN DROP NOT NULL，只能整表重建；
        ``payload_annotations`` 有指向本表的 ON DELETE CASCADE 外键，DROP 旧表会
        连带删掉用户注解，所以整段重建在 foreign_keys=OFF 下完成，重建后再打开。
        新库（含本次 create_all）建出来就是可空，探测到没有 NOT NULL 残留就跳过。
        """
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
            rows = conn.exec_driver_sql("PRAGMA table_info(llm_payloads)").fetchall()
            body_column = next(
                (row for row in rows if row[1] == "request_body_json"), None
            )
            if body_column is None or not body_column[3]:
                return
            old_columns = {str(row[1]) for row in rows}
            # 只搬老表已有的列：老库缺的新列（loop_name 等）让 DDL 里的默认值生效。
            copy_columns = [c for c in _LLM_PAYLOAD_COLUMNS if c in old_columns]
            column_list = ", ".join(copy_columns)
            conn.exec_driver_sql("PRAGMA foreign_keys=OFF")
            try:
                conn.exec_driver_sql("BEGIN")
                try:
                    conn.exec_driver_sql(_llm_payloads_rebuild_ddl())
                    conn.exec_driver_sql(
                        f"INSERT INTO llm_payloads_new ({column_list}) "
                        f"SELECT {column_list} FROM llm_payloads"
                    )
                    conn.exec_driver_sql("DROP TABLE llm_payloads")
                    conn.exec_driver_sql(
                        "ALTER TABLE llm_payloads_new RENAME TO llm_payloads"
                    )
                    # DROP 旧表会连索引一起删掉，非唯一索引这里补回；
                    # uq_payloads_session_loop 由调用方在去重之后创建。
                    conn.exec_driver_sql(
                        "CREATE INDEX IF NOT EXISTS idx_payloads_session "
                        "ON llm_payloads (session_id, seq)"
                    )
                    conn.exec_driver_sql("COMMIT")
                except Exception:
                    conn.exec_driver_sql("ROLLBACK")
                    raise
            finally:
                conn.exec_driver_sql("PRAGMA foreign_keys=ON")
            orphans = conn.exec_driver_sql("PRAGMA foreign_key_check").fetchall()
            if orphans:
                logger.warning(
                    "llm_payloads 重建后存在 %d 条外键孤儿，交由 FK 清理逻辑处理",
                    len(orphans),
                )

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
    # 写入队列
    # ------------------------------------------------------------------

    async def enqueue_completed(
        self,
        record: PayloadRecord,
        summary: PayloadResponseSummary | None,
        duration_ms: int | None,
        error: str | None = None,
    ) -> None:
        async with self._lock:
            if record.session_id in self._blocked_sessions:
                return
            queue = self._queues.get(record.session_id)
            if queue is None:
                queue = asyncio.Queue()
                self._queues[record.session_id] = queue
                self._workers[record.session_id] = asyncio.create_task(
                    self._worker(record.session_id, queue)
                )
            queue.put_nowait(("completed", (record, summary, duration_ms, error)))

    async def purge_session(self, session_id: str) -> None:
        await self.block_session(session_id)
        await self.purge_blocked_session(session_id)

    async def block_session(self, session_id: str) -> None:
        async with self._lock:
            self._blocked_sessions.add(session_id)
            self._block_counts[session_id] = self._block_counts.get(session_id, 0) + 1
            drain_task = self._drain_tasks.get(session_id)
            if drain_task is None:
                drain_task = asyncio.create_task(self.close_session(session_id))
                self._drain_tasks[session_id] = drain_task
                drain_task.add_done_callback(
                    lambda done, sid=session_id: self._forget_drain_task(sid, done)
                )
        try:
            await asyncio.shield(drain_task)
        except asyncio.CancelledError:
            await drain_task
            raise

    def _forget_drain_task(self, session_id: str, task: asyncio.Task[None]) -> None:
        if self._drain_tasks.get(session_id) is task:
            self._drain_tasks.pop(session_id, None)

    async def unblock_session(self, session_id: str) -> None:
        async with self._lock:
            remaining = self._block_counts.get(session_id, 0) - 1
            if remaining > 0:
                self._block_counts[session_id] = remaining
            else:
                self._block_counts.pop(session_id, None)
                self._blocked_sessions.discard(session_id)

    async def purge_blocked_session(self, session_id: str) -> None:
        await asyncio.to_thread(self._purge_session_sync, session_id)

    async def purge_snapshots(self, session_id: str) -> None:
        await asyncio.to_thread(self._purge_snapshots_sync, session_id)

    async def purge_snapshots_if_stale(self, session_id: str, cutoff: str) -> bool:
        return await asyncio.to_thread(
            self._purge_snapshots_if_stale_sync,
            session_id,
            cutoff,
        )

    async def purge_metrics_before(self, cutoff: str) -> None:
        await asyncio.to_thread(self._purge_metrics_before_sync, cutoff)

    async def close_session(self, session_id: str) -> None:
        async with self._lock:
            queue = self._queues.pop(session_id, None)
            task = self._workers.pop(session_id, None)
        if queue is None or task is None:
            return
        await queue.join()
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

    async def _worker(
        self,
        session_id: str,
        queue: asyncio.Queue[tuple[str, Any]],
    ) -> None:
        while True:
            try:
                op, payload = await asyncio.wait_for(
                    queue.get(),
                    timeout=self._worker_idle_timeout_s,
                )
            except TimeoutError:
                async with self._lock:
                    current_task = asyncio.current_task()
                    if (
                        queue.empty()
                        and self._queues.get(session_id) is queue
                        and self._workers.get(session_id) is current_task
                    ):
                        self._queues.pop(session_id, None)
                        self._workers.pop(session_id, None)
                        return
                continue
            try:
                await asyncio.to_thread(self._apply, op, payload)
            except Exception:
                logger.warning("payload log write failed", exc_info=True)
            finally:
                queue.task_done()

    # ------------------------------------------------------------------
    # 读取 / 标注（在用：payload 调试面板）
    # ------------------------------------------------------------------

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
        # 正文的真源是文件；老行的正文还在库里，回落读它，免得历史记录变成空白页。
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

    # ------------------------------------------------------------------
    # 写入实现
    # ------------------------------------------------------------------

    def _apply(self, op: str, payload: Any) -> None:
        if op != "completed":
            raise ValueError(f"unknown payload write operation: {op}")
        record, summary, duration_ms, error = payload
        self._upsert_completed(record, summary, duration_ms, error)

    def _upsert_completed(
        self,
        record: PayloadRecord,
        summary: PayloadResponseSummary | None,
        duration_ms: int | None,
        error: str | None,
    ) -> None:
        finished_at = record.finished_at or _now_iso()
        summary_json, prompt_tokens, completion_tokens, cached_tokens = (
            self._response_values(summary)
        )
        next_seq = (
            sa.select(sa.func.coalesce(sa.func.max(LlmPayload.seq), 0) + 1)
            .where(LlmPayload.session_id == record.session_id)
            .scalar_subquery()
        )
        with self._sessionmaker() as s:
            db.lock_session_transaction(s, record.session_id)
            if db.is_postgresql(s):
                session_exists = s.execute(
                    sa.select(SessionRow.id).where(SessionRow.id == record.session_id)
                ).scalar_one_or_none()
                if session_exists is None:
                    return
            existing_id = s.execute(
                sa.select(LlmPayload.id).where(
                    LlmPayload.session_id == record.session_id,
                    LlmPayload.loop_name == record.loop_name,
                )
            ).scalar_one_or_none()
            if existing_id is not None:
                s.execute(
                    sa.delete(PayloadAnnotationRow).where(
                        PayloadAnnotationRow.payload_id == existing_id
                    )
                )
            # 正文写文件，库里只留计数：每轮重写全量消息历史会把主库 WAL 顶爆，
            # 而列表视图要的本来就只是这两个整数。
            self._bodies.write(record.session_id, record.id, record.request_body)
            if existing_id is not None and existing_id != record.id:
                # upsert 会把这一行的 id 换成本次的，旧正文文件不再有行指向它。
                self._bodies.delete(record.session_id, str(existing_id))
            message_count, tools_count = _body_counts(record.request_body)
            insert_stmt = db.dialect_insert(s)(LlmPayload).values(
                id=record.id,
                session_id=record.session_id,
                loop_name=record.loop_name,
                chat_run_id=record.chat_run_id,
                seq=next_seq,
                model=record.model,
                request_body_json=None,
                message_count=message_count,
                tools_count=tools_count,
                response_summary_json=summary_json,
                started_at=record.started_at,
                finished_at=finished_at,
                duration_ms=duration_ms,
                error=error,
                source=record.source,
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                cached_tokens=cached_tokens,
                request_url=record.request_url,
                decision_trace_json=(
                    json.dumps(record.decision_trace, ensure_ascii=False)
                    if record.decision_trace
                    else None
                ),
            )
            excluded = insert_stmt.excluded
            s.execute(
                insert_stmt.on_conflict_do_update(
                    index_elements=["session_id", "loop_name"],
                    set_={
                        "id": excluded.id,
                        "chat_run_id": excluded.chat_run_id,
                        "model": excluded.model,
                        "request_body_json": excluded.request_body_json,
                        "response_summary_json": excluded.response_summary_json,
                        "started_at": excluded.started_at,
                        "finished_at": excluded.finished_at,
                        "duration_ms": excluded.duration_ms,
                        "error": excluded.error,
                        "source": excluded.source,
                        "prompt_tokens": excluded.prompt_tokens,
                        "completion_tokens": excluded.completion_tokens,
                        "cached_tokens": excluded.cached_tokens,
                        "request_url": excluded.request_url,
                        "decision_trace_json": excluded.decision_trace_json,
                    },
                )
            )
            s.execute(
                sa.insert(LlmCallMetric).values(
                    node_id=db.get_host_id(),
                    stream_duration_ms=record.stream_duration_ms,
                    id=record.id,
                    session_id=record.session_id,
                    loop_name=record.loop_name,
                    chat_run_id=record.chat_run_id,
                    model=record.model,
                    source=record.source,
                    finished_at=finished_at,
                    duration_ms=duration_ms,
                    error=error,
                    prompt_tokens=prompt_tokens,
                    completion_tokens=completion_tokens,
                    cached_tokens=cached_tokens,
                )
            )
            s.commit()

    @staticmethod
    def _response_values(
        summary: PayloadResponseSummary | None,
    ) -> tuple[str | None, int | None, int | None, int | None]:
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
        usage = summary.usage if summary is not None and summary.usage else {}
        prompt_tokens = token_count(usage.get("prompt_tokens"))
        completion_tokens = token_count(usage.get("completion_tokens"))
        return (
            summary_json,
            prompt_tokens,
            completion_tokens,
            summary.cached_tokens if summary is not None else None,
        )

    def _purge_session_sync(self, session_id: str) -> None:
        with self._sessionmaker() as s:
            s.execute(sa.delete(LlmPayload).where(LlmPayload.session_id == session_id))
            s.execute(
                sa.delete(LlmCallMetric).where(LlmCallMetric.session_id == session_id)
            )
            s.commit()
        self._bodies.purge_session(session_id)

    def _purge_snapshots_sync(self, session_id: str) -> None:
        with self._sessionmaker() as s:
            s.execute(sa.delete(LlmPayload).where(LlmPayload.session_id == session_id))
            s.commit()
        self._bodies.purge_session(session_id)

    def _purge_snapshots_if_stale_sync(self, session_id: str, cutoff: str) -> bool:
        session_is_stale = sa.exists(
            sa.select(SessionRow.id).where(
                SessionRow.id == session_id,
                SessionRow.is_pinned.is_(False),
                SessionRow.updated_at < cutoff,
            )
        )
        with self._sessionmaker() as s:
            result = s.execute(
                sa.delete(LlmPayload).where(
                    LlmPayload.session_id == session_id,
                    session_is_stale,
                )
            )
            s.commit()
            purged = db.rowcount(result) > 0
        if purged:
            self._bodies.purge_session(session_id)
        return purged

    def _purge_metrics_before_sync(self, cutoff: str) -> None:
        with self._sessionmaker() as s:
            s.execute(
                sa.delete(LlmCallMetric).where(LlmCallMetric.finished_at < cutoff)
            )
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
        # Include empty chart intervals without creating unbounded responses for
        # unusually large API ranges. The UI's widest range has 2016 intervals.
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
