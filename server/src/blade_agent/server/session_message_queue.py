"""会话消息队列：后端持久化的等待消息、逐条接续与立即补充。

设计见 ``docs/specs/260910-session-message-queue/design.md``（issue #2529）。
三个关键约定：

1. **两条消费路径互相独立**。普通等待消息只由 :meth:`SessionMessageQueueService.dispatch_next`
   领取并作为新一轮任务启动；「立即补充」消息走 ``delivering`` 状态，由当前运行
   runner 接收 AppendInput 后写入带 command_id 的历史回执，由 R4 同事务消费。
   普通等待消息永远不会被运行中的补充通道拿走。
2. **先提交后广播**。每个变更在一个事务里写库并提升 ``revision``，提交成功后才广播
   权威快照；广播失败不回滚已经成立的事实。
3. **没有内存兜底**。写库失败就是失败，不允许"写库失败仍算入队成功"——那会让用户
   以为消息已经排上队，而服务重启后它根本不存在。

恢复边界（只使用现有状态、版本和 claim token）：
- 已确认入 Redis：保持 claimed/delivering，等待持久回执，不重复发送。
- 明确未投递或 run_rejected：仅本次版本可退回 pending；启动失败暂停等待用户重试。
- 发送结果未知：保持不可变 payload，记录 error；维护周期先对账再领取一次同 ID 重投。
- 回执已消费 / 后续 attempt 已领取：旧失败补偿无效，不改状态或 revision。
- 普通 observer 取消：不停止 run，不把已接纳的消息退回等待。
- 立即补充的查询与状态变更在 worker 读写数据库；开始变更后，发送或精确补偿
  与原 loop 广播作为一次取消安全操作完成，再向 producer 传播取消。
"""

from __future__ import annotations

import asyncio
import logging
import inspect
import json
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Protocol, cast

import sqlalchemy as sa
from sqlalchemy.orm import Session, sessionmaker

from blade_agent.host import db
from blade_agent.host._async_io import run_async_cancellation_safe, run_sync_cancellation_safe
from blade_agent.host.db_models import SessionRuntimeRow, SessionRow
from blade_agent.host.runner_port import RunAcceptedError, RunDeliveryRejected, RunRejectedError

from .db_models import PreparedChatRequestRow, QueuedChatMessageRow, SessionMessageQueueRow

log = logging.getLogger(__name__)

STATUS_PENDING = "pending"
STATUS_DELIVERING = "delivering"
STATUS_CLAIMED = "claimed"
STATUS_CONSUMED = "consumed"
STATUS_CANCELLED = "cancelled"

# 队列视图（用户看到的"待执行"）里的状态；其余状态已经退出队列。
ACTIVE_STATUSES = (STATUS_PENDING, STATUS_DELIVERING)

PAUSE_REASON_USER_STOP = "user_stop"
PAUSE_REASON_RUN_FAILED = "run_failed"
PAUSE_REASON_SERVER_RESTART = "server_restart"
# 这一轮没有留下终态（chat:end 丢失等）：不知道它算不算正常结束，暂停等用户确认。
PAUSE_REASON_RUN_UNKNOWN = "run_unknown"

class RunStarter(Protocol):
    async def __call__(self, sid: str | None, data: dict[str, object], *,
                       queued_item: QueuedMessage | None = None) -> dict[str, object] | None: ...
SnapshotBroadcaster = Callable[["QueueSnapshot"], Awaitable[None]]


class QueueRequestContext(Protocol):
    """按请求保存的渠道 Context，由队列维护其生命周期。"""

    async def mark_queued(self, session_id: str, request_id: str) -> None: ...

    async def exists(self, session_id: str, request_id: str) -> bool: ...

    async def clear(self, session_id: str, request_id: str) -> None: ...

# 本实例上正在运行的 chat 的运行标识。补充投递用它绑定目标运行，避免"投递给旧运行
# 的补充被后一轮误消费"。只记本进程发起的运行——跨实例的运行各自由自己的实例记账。
_active_chat_runs: dict[str, str] = {}


def new_chat_run_id() -> str:
    return f"run_{uuid.uuid4().hex[:12]}"


def register_active_chat_run(session_id: str, run_id: str) -> None:
    _active_chat_runs[session_id] = run_id


def clear_active_chat_run(session_id: str, run_id: str) -> None:
    if _active_chat_runs.get(session_id) == run_id:
        _active_chat_runs.pop(session_id, None)


def active_chat_run_id(session_id: str) -> str | None:
    return _active_chat_runs.get(session_id)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _new_item_id() -> str:
    return f"qm_{uuid.uuid4().hex[:12]}"


def _new_execution_id() -> str:
    return f"ex_{uuid.uuid4().hex[:12]}"


class QueueConflict(Exception):
    """乐观并发或状态校验失败。``snapshot`` 是服务端当下的权威状态。"""

    def __init__(self, message: str, snapshot: "QueueSnapshot") -> None:
        super().__init__(message)
        self.message = message
        self.snapshot = snapshot


@dataclass(frozen=True)
class QueuedMessage:
    id: str
    session_id: str
    content: str
    position: int
    version: int
    status: str
    client_request_id: str | None = None
    target_run_id: str | None = None
    execution_id: str | None = None
    error: str | None = None
    created_at: str = ""
    updated_at: str = ""

    def to_payload(self) -> dict[str, object]:
        """对外载荷。``client_request_id`` 与 ``execution_id`` 是内部记账字段，不外发。"""
        payload: dict[str, object] = {
            "id": self.id,
            "content": self.content,
            "position": self.position,
            "version": self.version,
            "status": self.status,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }
        if self.target_run_id is not None:
            payload["target_run_id"] = self.target_run_id
        if self.error is not None:
            payload["error"] = self.error
        return payload


@dataclass(frozen=True)
class QueueSnapshot:
    session_id: str
    revision: int
    paused: bool
    pause_reason: str | None
    items: list[QueuedMessage] = field(default_factory=list)

    def to_payload(self) -> dict[str, object]:
        return {
            "session_id": self.session_id,
            "revision": self.revision,
            "paused": self.paused,
            "pause_reason": self.pause_reason,
            "items": [item.to_payload() for item in self.items],
        }

    def pending_ids(self) -> list[str]:
        return [item.id for item in self.items if item.status == STATUS_PENDING]


def _to_message(row: QueuedChatMessageRow) -> QueuedMessage:
    # ORM 列在类型上是 Column[T]，读出来必须显式收窄（与 auth.py 同样的写法）。
    return QueuedMessage(
        id=str(row.id),
        session_id=str(row.session_id),
        content=str(row.content),
        position=cast(int, row.position),
        version=cast(int, row.version),
        status=str(row.status),
        client_request_id=(
            str(row.client_request_id) if row.client_request_id is not None else None
        ),
        target_run_id=str(row.target_run_id) if row.target_run_id is not None else None,
        execution_id=str(row.execution_id) if row.execution_id is not None else None,
        error=str(row.error) if row.error is not None else None,
        created_at=str(row.created_at),
        updated_at=str(row.updated_at),
    )


class SessionMessageQueueStore:
    """队列两表的读写与并发约束。业务判定不在这里。"""

    def __init__(self, db_path: str | Path) -> None:
        self._db_path = db_path
        self._sessionmaker: sessionmaker[Session] | None = None

    @property
    def _sessions(self) -> sessionmaker[Session]:
        """数据库连接按需建立：没有等待消息的进程不该在启动时打开这张表。"""
        if self._sessionmaker is None:
            self._sessionmaker = db.get_sessionmaker(self._db_path)
        return self._sessionmaker

    # —— 读取 ——

    def _snapshot(self, session: Session, session_id: str) -> QueueSnapshot:
        queue_row = session.get(SessionMessageQueueRow, session_id)
        rows = list(
            session.query(QueuedChatMessageRow)
            .filter(
                QueuedChatMessageRow.session_id == session_id,
                QueuedChatMessageRow.status.in_(ACTIVE_STATUSES),
            )
            .order_by(
                QueuedChatMessageRow.position.asc(),
                QueuedChatMessageRow.created_at.asc(),
                QueuedChatMessageRow.id.asc(),
            )
            .all()
        )
        return QueueSnapshot(
            session_id=session_id,
            revision=cast(int, queue_row.revision) if queue_row is not None else 0,
            paused=bool(queue_row.paused) if queue_row is not None else False,
            pause_reason=(
                str(queue_row.pause_reason)
                if queue_row is not None and queue_row.pause_reason is not None
                else None
            ),
            items=[_to_message(row) for row in rows],
        )

    def snapshot(self, session_id: str) -> QueueSnapshot:
        with self._sessions() as session:
            return self._snapshot(session, session_id)

    def is_paused(self, session_id: str) -> bool:
        with self._sessions() as session:
            queue_row = session.get(SessionMessageQueueRow, session_id)
            return bool(queue_row.paused) if queue_row is not None else False

    def item(self, session_id: str, item_id: str) -> QueuedMessage | None:
        with self._sessions() as session:
            row = (
                session.query(QueuedChatMessageRow)
                .filter(
                    QueuedChatMessageRow.id == item_id,
                    QueuedChatMessageRow.session_id == session_id,
                )
                .one_or_none()
            )
            return _to_message(row) if row is not None else None

    def has_claimed_request(self, session_id: str, client_request_id: str) -> bool:
        """Claimed rows are durable but intentionally absent from the active queue snapshot."""
        with self._sessions() as session:
            return session.query(QueuedChatMessageRow.id).filter(
                QueuedChatMessageRow.session_id == session_id,
                QueuedChatMessageRow.client_request_id == client_request_id,
                QueuedChatMessageRow.status == STATUS_CLAIMED,
            ).first() is not None

    # —— 写入辅助 ——

    def _queue_row(self, session: Session, session_id: str, now: str) -> None:
        """确保队列行存在。改字段一律用 UPDATE 语句，不依赖这里的对象状态。"""
        if session.get(SessionMessageQueueRow, session_id) is None:
            session.add(
                SessionMessageQueueRow(
                    session_id=session_id,
                    revision=0,
                    paused=False,
                    pause_reason=None,
                    updated_at=now,
                )
            )
            session.flush()

    def _bump_revision(self, session: Session, session_id: str, now: str) -> None:
        self._queue_row(session, session_id, now)
        session.execute(
            sa.update(SessionMessageQueueRow)
            .where(SessionMessageQueueRow.session_id == session_id)
            .values(
                revision=SessionMessageQueueRow.revision + 1,
                updated_at=now,
            )
        )

    def _next_position(self, session: Session, session_id: str) -> int:
        current = session.execute(
            sa.select(sa.func.max(QueuedChatMessageRow.position)).where(
                QueuedChatMessageRow.session_id == session_id,
                QueuedChatMessageRow.status.in_(ACTIVE_STATUSES),
            )
        ).scalar()
        return (int(current) if current is not None else -1) + 1

    @staticmethod
    def _lock(session: Session, session_id: str) -> None:
        """在读取版本前取得写锁，避免 SQLite 的延迟事务覆盖并发修改。"""
        if db.is_postgresql(session):
            db.lock_session_transaction(session, session_id)
        else:
            session.execute(sa.text("BEGIN IMMEDIATE"))

    def _insert(
        self,
        session: Session,
        *,
        session_id: str,
        content: str,
        status: str,
        client_request_id: str | None,
        now: str,
        target_run_id: str | None = None,
    ) -> QueuedChatMessageRow:
        row = QueuedChatMessageRow(
            id=_new_item_id(),
            session_id=session_id,
            client_request_id=client_request_id,
            position=self._next_position(session, session_id),
            content=content,
            version=1,
            status=status,
            target_run_id=target_run_id,
            execution_id=None,
            error=None,
            created_at=now,
            updated_at=now,
        )
        session.add(row)
        return row

    # —— 写入 ——

    def enqueue(
        self,
        session_id: str,
        content: str,
        *,
        client_request_id: str | None = None,
        prepared_options: dict[str, object] | None = None,
    ) -> QueueSnapshot:
        """入队一条普通等待消息。同 ``(session_id, client_request_id)`` 幂等。"""
        now = _now_iso()
        with self._sessions() as session:
            self._lock(session, session_id)
            request_payload = json.dumps(
                {"message": content, "options": prepared_options},
                sort_keys=True, separators=(",", ":"),
            )
            if client_request_id:
                existing = (
                    session.query(QueuedChatMessageRow)
                    .filter(
                        QueuedChatMessageRow.session_id == session_id,
                        QueuedChatMessageRow.client_request_id == client_request_id,
                    )
                    .one_or_none()
                )
                if existing is not None:
                    receipt = session.get(PreparedChatRequestRow, (session_id, client_request_id))
                    if (receipt is not None or prepared_options is not None) and (receipt is None or str(receipt.payload) != request_payload):
                        raise QueueConflict("同一请求 ID 不能变更发送内容或参数", self._snapshot(session, session_id))
                    return self._snapshot(session, session_id)
            item = self._insert(
                session,
                session_id=session_id,
                content=content,
                status=STATUS_PENDING,
                client_request_id=client_request_id,
                now=now,
            )
            if prepared_options is not None:
                if not client_request_id:
                    raise ValueError("prepared input requires client_request_id")
                session.add(PreparedChatRequestRow(
                    session_id=session_id, client_request_id=client_request_id,
                    item_id=item.id, payload=request_payload,
                ))
            self._bump_revision(session, session_id, now)
            session.commit()
            return self._snapshot(session, session_id)

    def prepared_request(self, session_id: str, request_id: str) -> dict[str, object]:
        with self._sessions() as session:
            receipt = session.get(PreparedChatRequestRow, (session_id, request_id))
            if receipt is None:
                return {"status": "not_found", "request_id": request_id}
            item = session.get(QueuedChatMessageRow, receipt.item_id)
            if item is None:
                raise RuntimeError("prepared input has no queue item")
            return {
                "status": "accepted", "request_id": request_id, "item_id": item.id,
                "queue_status": item.status, "execution_id": item.execution_id,
                "options": json.loads(str(receipt.payload))["options"],
            }

    def enqueue_supplement(self, session_id: str, content: str) -> QueueSnapshot:
        """内部通知等来源的补充消息：进入补充通道，由当前运行的接收点消费。"""
        now = _now_iso()
        with self._sessions() as session:
            self._lock(session, session_id)
            self._insert(
                session,
                session_id=session_id,
                content=content,
                status=STATUS_DELIVERING,
                client_request_id=None,
                now=now,
            )
            self._bump_revision(session, session_id, now)
            session.commit()
            return self._snapshot(session, session_id)

    def claim_next(self, session_id: str) -> QueuedMessage | None:
        """原子领取顺序最前的一条等待消息。返回 None 表示没有可领取的条目。"""
        now = _now_iso()
        with self._sessions() as session:
            self._lock(session, session_id)
            queue = session.get(SessionMessageQueueRow, session_id)
            if queue is not None and bool(queue.paused):
                return None
            head = (
                session.query(QueuedChatMessageRow)
                .filter(
                    QueuedChatMessageRow.session_id == session_id,
                    QueuedChatMessageRow.status == STATUS_PENDING,
                )
                .order_by(
                    QueuedChatMessageRow.position.asc(),
                    QueuedChatMessageRow.created_at.asc(),
                    QueuedChatMessageRow.id.asc(),
                )
                .first()
            )
            if head is None:
                return None
            execution_id = _new_execution_id()
            result = session.execute(
                sa.update(QueuedChatMessageRow)
                .where(
                    QueuedChatMessageRow.id == head.id,
                    QueuedChatMessageRow.status == STATUS_PENDING,
                )
                .values(
                    status=STATUS_CLAIMED,
                    execution_id=execution_id,
                    error=None,
                    version=QueuedChatMessageRow.version + 1,
                    updated_at=now,
                )
            )
            if db.rowcount(result) != 1:
                session.rollback()
                return None
            self._bump_revision(session, session_id, now)
            session.commit()
            claimed = self.item(session_id, str(head.id))
            if claimed is not None:
                return claimed
            return QueuedMessage(
                id=str(head.id),
                session_id=session_id,
                content=str(head.content),
                position=cast(int, head.position),
                version=cast(int, head.version) + 1,
                status=STATUS_CLAIMED,
                client_request_id=(
                    str(head.client_request_id)
                    if head.client_request_id is not None
                    else None
                ),
                execution_id=execution_id,
                created_at=str(head.created_at),
                updated_at=now,
            )

    def update_content(
        self,
        session_id: str,
        item_id: str,
        *,
        expected_version: int,
        content: str,
    ) -> QueueSnapshot:
        now = _now_iso()
        with self._sessions() as session:
            self._lock(session, session_id)
            item = self._require_pending(
                session, session_id, item_id, expected_version, action="修改"
            )
            if item.client_request_id is not None and session.get(PreparedChatRequestRow, (session_id, str(item.client_request_id))) is not None:
                raise QueueConflict("已保存的发送请求不能修改，请取消后重新发送", self._snapshot(session, session_id))
            session.execute(
                sa.update(QueuedChatMessageRow)
                .where(
                    QueuedChatMessageRow.id == item_id,
                    QueuedChatMessageRow.session_id == session_id,
                    QueuedChatMessageRow.status == STATUS_PENDING,
                )
                .values(
                    content=content,
                    version=QueuedChatMessageRow.version + 1,
                    updated_at=now,
                )
            )
            self._bump_revision(session, session_id, now)
            session.commit()
            return self._snapshot(session, session_id)

    def reorder(
        self,
        session_id: str,
        *,
        expected_revision: int,
        ordered_ids: list[str],
    ) -> QueueSnapshot:
        now = _now_iso()
        with self._sessions() as session:
            self._lock(session, session_id)
            snapshot = self._snapshot(session, session_id)
            if snapshot.revision != expected_revision:
                raise QueueConflict(
                    "队列已被其他操作更新，请按最新顺序重试",
                    snapshot,
                )
            current_ids = snapshot.pending_ids()
            if sorted(ordered_ids) != sorted(current_ids):
                raise QueueConflict(
                    "队列内容已变化，请刷新后重试",
                    snapshot,
                )
            position = 0
            for item_id in ordered_ids:
                session.execute(
                    sa.update(QueuedChatMessageRow)
                    .where(
                        QueuedChatMessageRow.id == item_id,
                        QueuedChatMessageRow.session_id == session_id,
                        QueuedChatMessageRow.status == STATUS_PENDING,
                    )
                    .values(position=position, updated_at=now)
                )
                position += 1
            self._bump_revision(session, session_id, now)
            session.commit()
            return self._snapshot(session, session_id)

    def cancel(
        self,
        session_id: str,
        item_id: str,
        *,
        expected_version: int | None = None,
    ) -> QueueSnapshot:
        now = _now_iso()
        with self._sessions() as session:
            self._lock(session, session_id)
            self._require_pending(
                session,
                session_id,
                item_id,
                expected_version,
                action="删除",
                check_version=expected_version is not None,
            )
            session.execute(
                sa.update(QueuedChatMessageRow)
                .where(
                    QueuedChatMessageRow.id == item_id,
                    QueuedChatMessageRow.status == STATUS_PENDING,
                )
                .values(
                    status=STATUS_CANCELLED,
                    version=QueuedChatMessageRow.version + 1,
                    updated_at=now,
                )
            )
            self._bump_revision(session, session_id, now)
            session.commit()
            return self._snapshot(session, session_id)

    def deliver(
        self,
        session_id: str,
        item_id: str,
        *,
        expected_version: int,
        target_run_id: str | None,
    ) -> QueueSnapshot:
        now = _now_iso()
        with self._sessions() as session:
            self._lock(session, session_id)
            item = self._require_pending(
                session, session_id, item_id, expected_version, action="立即补充"
            )
            if item.client_request_id is not None and session.get(PreparedChatRequestRow, (session_id, str(item.client_request_id))) is not None:
                raise QueueConflict("已保存的发送请求应作为独立输入执行", self._snapshot(session, session_id))
            session.execute(
                sa.update(QueuedChatMessageRow)
                .where(
                    QueuedChatMessageRow.id == item_id,
                    QueuedChatMessageRow.status == STATUS_PENDING,
                )
                .values(
                    status=STATUS_DELIVERING,
                    target_run_id=target_run_id,
                    error=None,
                    version=QueuedChatMessageRow.version + 1,
                    updated_at=now,
                )
            )
            self._bump_revision(session, session_id, now)
            session.commit()
            return self._snapshot(session, session_id)

    def recover_attempt(
        self, item: QueuedMessage, *, error: str, rejected: bool,
    ) -> tuple[QueueSnapshot, bool]:
        """Only the failed attempt can change its row; a receipt always wins.

        Explicit rejection -> pending, editable again.
        Unknown delivery -> same immutable claimed/delivering row, retryable.
        Receipt/new attempt -> no change, including no revision bump.
        """
        if item.status not in {STATUS_CLAIMED, STATUS_DELIVERING}:
            raise ValueError("only an in-flight queue attempt can be recovered")
        now = _now_iso()
        with self._sessions() as session:
            self._lock(session, item.session_id)
            result = session.execute(
                sa.update(QueuedChatMessageRow)
                .where(
                    QueuedChatMessageRow.id == item.id,
                    QueuedChatMessageRow.session_id == item.session_id,
                    QueuedChatMessageRow.status == item.status,
                    QueuedChatMessageRow.version == item.version,
                    QueuedChatMessageRow.execution_id == item.execution_id,
                    QueuedChatMessageRow.target_run_id == item.target_run_id,
                )
                .values(
                    status=STATUS_PENDING if rejected else item.status,
                    execution_id=None if rejected else item.execution_id,
                    target_run_id=None if rejected else item.target_run_id,
                    error=error,
                    version=QueuedChatMessageRow.version + 1,
                    updated_at=now,
                )
            )
            changed = db.rowcount(result) == 1
            if changed:
                self._bump_revision(session, item.session_id, now)
            session.commit()
            return self._snapshot(session, item.session_id), changed

    def retry_failed_attempt(self, item: QueuedMessage) -> QueuedMessage | None:
        """Lease one retry by version; successful sending waits for its receipt.

        The returned descriptor retains the previous error to identify an
        uncertain earlier send. The database error is cleared before the retry,
        so another maintenance tick cannot send again while this attempt waits.
        """
        if item.error is None or item.status not in {STATUS_CLAIMED, STATUS_DELIVERING}:
            return None
        now = _now_iso()
        with self._sessions() as session:
            self._lock(session, item.session_id)
            result = session.execute(sa.update(QueuedChatMessageRow).where(
                QueuedChatMessageRow.id == item.id,
                QueuedChatMessageRow.session_id == item.session_id,
                QueuedChatMessageRow.status == item.status,
                QueuedChatMessageRow.version == item.version,
                QueuedChatMessageRow.execution_id == item.execution_id,
                QueuedChatMessageRow.target_run_id == item.target_run_id,
                QueuedChatMessageRow.error.is_not(None),
            ).values(error=None, version=QueuedChatMessageRow.version + 1, updated_at=now))
            if db.rowcount(result) != 1:
                return None
            self._bump_revision(session, item.session_id, now)
            session.commit()
        return replace(item, version=item.version + 1, updated_at=now)

    def failed_attempts(self, session_id: str) -> list[QueuedMessage]:
        with self._sessions() as session:
            rows = session.query(QueuedChatMessageRow).filter(
                QueuedChatMessageRow.session_id == session_id,
                QueuedChatMessageRow.status.in_((STATUS_CLAIMED, STATUS_DELIVERING)),
                QueuedChatMessageRow.error.is_not(None),
            ).order_by(QueuedChatMessageRow.position.asc()).all()
            return [_to_message(row) for row in rows]

    def finish_claim(self, session_id: str, item_id: str) -> None:
        """已运行条目退出恢复集合，无论成功或失败都不能在重启后重跑。"""
        with self._sessions() as session:
            self._lock(session, session_id)
            session.execute(
                sa.update(QueuedChatMessageRow)
                .where(
                    QueuedChatMessageRow.session_id == session_id,
                    QueuedChatMessageRow.id == item_id,
                    QueuedChatMessageRow.status == STATUS_CLAIMED,
                )
                .values(status=STATUS_CONSUMED, updated_at=_now_iso())
            )
            session.commit()

    def release_claimed(self, session_id: str) -> QueueSnapshot:
        """把"已领取但运行已经不在"的条目退回等待（进程重启后的恢复）。

        只用于重启恢复：一轮正常收尾时 ``claimed`` 就是这一轮正在执行的那条消息，
        退回它会重复执行。
        """
        now = _now_iso()
        with self._sessions() as session:
            self._lock(session, session_id)
            result = session.execute(
                sa.update(QueuedChatMessageRow)
                .where(
                    QueuedChatMessageRow.session_id == session_id,
                    QueuedChatMessageRow.status == STATUS_CLAIMED,
                )
                .values(
                    status=STATUS_PENDING,
                    execution_id=None,
                    target_run_id=None,
                    version=QueuedChatMessageRow.version + 1,
                    updated_at=now,
                )
            )
            if db.rowcount(result) == 0:
                return self._snapshot(session, session_id)
            self._bump_revision(session, session_id, now)
            session.commit()
            return self._snapshot(session, session_id)

    def release_deliveries(self, session_id: str, run_id: str | None) -> QueueSnapshot:
        """运行结束时把未被接收的补充条目退回等待，正文不丢。"""
        now = _now_iso()
        with self._sessions() as session:
            self._lock(session, session_id)
            conditions = [
                QueuedChatMessageRow.session_id == session_id,
                QueuedChatMessageRow.status == STATUS_DELIVERING,
            ]
            if run_id is not None:
                conditions.append(sa.or_(
                    QueuedChatMessageRow.target_run_id == run_id,
                    QueuedChatMessageRow.target_run_id.is_(None),
                ))
            result = session.execute(
                sa.update(QueuedChatMessageRow)
                .where(*conditions)
                .values(
                    status=STATUS_PENDING,
                    target_run_id=None,
                    version=QueuedChatMessageRow.version + 1,
                    updated_at=now,
                )
            )
            if db.rowcount(result) == 0:
                return self._snapshot(session, session_id)
            self._bump_revision(session, session_id, now)
            session.commit()
            return self._snapshot(session, session_id)

    def consume_supplements(self, session_id: str, run_id: str | None) -> list[str]:
        """补充接收点：取走属于当前运行的补充条目并标记已消费。"""
        now = _now_iso()
        with self._sessions() as session:
            self._lock(session, session_id)
            conditions = [
                QueuedChatMessageRow.session_id == session_id,
                QueuedChatMessageRow.status == STATUS_DELIVERING,
            ]
            if run_id is not None:
                conditions.append(
                    sa.or_(
                        QueuedChatMessageRow.target_run_id.is_(None),
                        QueuedChatMessageRow.target_run_id == run_id,
                    )
                )
            rows = (
                session.query(QueuedChatMessageRow)
                .filter(*conditions)
                .order_by(
                    QueuedChatMessageRow.position.asc(),
                    QueuedChatMessageRow.created_at.asc(),
                )
                .all()
            )
            if not rows:
                return []
            contents = [str(row.content) for row in rows]
            session.execute(
                sa.update(QueuedChatMessageRow)
                .where(
                    QueuedChatMessageRow.session_id == session_id,
                    QueuedChatMessageRow.id.in_([str(row.id) for row in rows]),
                )
                .values(
                    status=STATUS_CONSUMED,
                    version=QueuedChatMessageRow.version + 1,
                    updated_at=now,
                )
            )
            self._bump_revision(session, session_id, now)
            session.commit()
            return contents

    def set_paused(
        self,
        session_id: str,
        *,
        paused: bool,
        reason: str | None,
        only_if_active: bool = False,
    ) -> QueueSnapshot:
        now = _now_iso()
        with self._sessions() as session:
            self._lock(session, session_id)
            snapshot = self._snapshot(session, session_id)
            if only_if_active and not snapshot.items:
                claimed = session.query(QueuedChatMessageRow.id).filter(
                    QueuedChatMessageRow.session_id == session_id,
                    QueuedChatMessageRow.status == STATUS_CLAIMED,
                ).first()
                if claimed is None:
                    return snapshot
            if paused and snapshot.paused and snapshot.pause_reason == reason:
                return snapshot
            if not paused and not snapshot.paused and not snapshot.items:
                return snapshot
            self._queue_row(session, session_id, now)
            session.execute(
                sa.update(SessionMessageQueueRow)
                .where(SessionMessageQueueRow.session_id == session_id)
                .values(paused=paused, pause_reason=reason if paused else None)
            )
            self._bump_revision(session, session_id, now)
            session.commit()
            return self._snapshot(session, session_id)

    def delete_session(self, session_id: str) -> int:
        with self._sessions() as session:
            self._lock(session, session_id)
            session.execute(sa.delete(PreparedChatRequestRow).where(PreparedChatRequestRow.session_id == session_id))
            result = session.execute(
                sa.delete(QueuedChatMessageRow).where(
                    QueuedChatMessageRow.session_id == session_id
                )
            )
            session.execute(
                sa.delete(SessionMessageQueueRow).where(
                    SessionMessageQueueRow.session_id == session_id
                )
            )
            session.commit()
            return db.rowcount(result)

    def recoverable_session_ids(self, *, retained_only: bool = False) -> list[str]:
        """重启恢复要处理的会话：还有等待中、投递中或已领取的条目。

        已领取也要算进来——进程重启后它的运行已经不存在，不退回去这条消息就永远
        不会被执行，也不会出现在用户能看到的队列里。

        不按创建进程过滤；保留的电脑/回放调度按真实能力筛选。
        """
        with self._sessions() as session:
            statement = sa.select(QueuedChatMessageRow.session_id).where(
                QueuedChatMessageRow.status.in_((*ACTIVE_STATUSES, STATUS_CLAIMED))
            )
            if retained_only:
                statement = statement.add_columns(SessionRuntimeRow.runtime_type, SessionRow.replay_state).outerjoin(
                    SessionRuntimeRow, SessionRuntimeRow.session_id == QueuedChatMessageRow.session_id,
                ).outerjoin(SessionRow, SessionRow.id == QueuedChatMessageRow.session_id)
                rows = session.execute(statement.distinct()).all()
                return [str(sid) for sid, kind, replay in rows if kind == "native" or _is_replay_state(replay)]
            rows = session.execute(statement.distinct()).all()
            return [str(row[0]) for row in rows]

    def _require_pending(
        self,
        session: Session,
        session_id: str,
        item_id: str,
        expected_version: int | None,
        *,
        action: str,
        check_version: bool = True,
    ) -> QueuedChatMessageRow:
        row = (
            session.query(QueuedChatMessageRow)
            .filter(
                QueuedChatMessageRow.id == item_id,
                QueuedChatMessageRow.session_id == session_id,
            )
            .one_or_none()
        )
        snapshot = self._snapshot(session, session_id)
        if row is None:
            raise QueueConflict(f"该消息已不在队列中，无法{action}", snapshot)
        if str(row.status) != STATUS_PENDING:
            raise QueueConflict(f"该消息已开始执行，无法{action}", snapshot)
        if (
            check_version
            and expected_version is not None
            and cast(int, row.version) != expected_version
        ):
            raise QueueConflict(f"该消息已被其他操作更新，无法{action}", snapshot)
        return row


class SessionMessageQueueService:
    """队列领域服务：状态机、冲突判定、调度触发，以及权威快照的广播。"""

    def __init__(
        self,
        store: SessionMessageQueueStore,
        *,
        request_context: QueueRequestContext | None = None,
    ) -> None:
        self._store = store
        self._run_starter: RunStarter | None = None
        self._broadcaster: SnapshotBroadcaster | None = None
        self._request_context = request_context
        self._run_active: Callable[[str], bool | Awaitable[bool]] = lambda _session_id: False
        self._run_id_resolver: Callable[[str], Awaitable[str | None]] | None = None
        self._input_sender: Callable[[str, str, str, str], Awaitable[None]] | None = None
        self._receipt_reconciler: Callable[[str], Awaitable[None]] | None = None
        self._dispatch_tasks: set[asyncio.Task[None]] = set()
        self._dispatching: set[str] = set()
        self._dispatch_router: Callable[[str], Awaitable[bool]] | None = None

    # —— 组合期注入（避免领域模块反向依赖 socket 层）——

    def set_dispatch_router(self, router: Callable[[str], Awaitable[bool]]) -> None:
        self._dispatch_router = router

    def set_run_starter(self, starter: RunStarter | None) -> None:
        self._run_starter = starter

    def set_broadcaster(self, broadcaster: SnapshotBroadcaster | None) -> None:
        self._broadcaster = broadcaster

    def set_run_active_resolver(self, resolver: Callable[[str], bool | Awaitable[bool]]) -> None:
        self._run_active = resolver

    def set_runner_delivery(
        self, resolve_run_id: Callable[[str], Awaitable[str | None]],
        send_input: Callable[[str, str, str, str], Awaitable[None]],
        reconcile_receipts: Callable[[str], Awaitable[None]] | None = None,
    ) -> None:
        self._run_id_resolver = resolve_run_id
        self._input_sender = send_input
        self._receipt_reconciler = reconcile_receipts

    async def is_run_active(self, session_id: str) -> bool:
        """这个会话是否有一轮正在跑的任务。

        socket 层与 chat:send 的排队判定都用这一份，避免两边各写一套后漂移。
        """
        value = self._run_active(session_id)
        return bool(await value if inspect.isawaitable(value) else value)

    @property
    def store(self) -> SessionMessageQueueStore:
        return self._store

    # —— 广播 ——

    async def _broadcast(self, snapshot: QueueSnapshot) -> None:
        if self._broadcaster is None:
            return
        try:
            await self._broadcaster(snapshot)
        except Exception:
            log.warning(
                "failed to broadcast queue snapshot for %s",
                snapshot.session_id,
                exc_info=True,
            )

    # —— 查询与变更 ——

    def snapshot(self, session_id: str) -> QueueSnapshot:
        return self._store.snapshot(session_id)

    async def enqueue(
        self,
        session_id: str,
        content: str,
        *,
        client_request_id: str | None = None,
        dispatch: bool = True,
        prepared_options: dict[str, object] | None = None,
    ) -> QueueSnapshot:
        snapshot = await run_sync_cancellation_safe(
            self._store.enqueue, session_id, content, client_request_id=client_request_id,
            prepared_options=prepared_options,
        )
        if client_request_id:
            active = any(
                item.client_request_id == client_request_id and item.status == STATUS_PENDING
                for item in snapshot.items
            )
            if not active:
                active = await asyncio.to_thread(
                    self._store.has_claimed_request, session_id, client_request_id,
                )
            if self._request_context is not None:
                if active:
                    await self._request_context.mark_queued(session_id, client_request_id)
                else:
                    await self._request_context.clear(session_id, client_request_id)
        await self._broadcast(snapshot)
        if dispatch:
            self.request_dispatch(session_id)
        return snapshot

    async def update_content(
        self,
        session_id: str,
        item_id: str,
        *,
        expected_version: int,
        content: str,
    ) -> QueueSnapshot:
        snapshot = self._store.update_content(
            session_id, item_id, expected_version=expected_version, content=content
        )
        await self._broadcast(snapshot)
        return snapshot

    async def reorder(
        self,
        session_id: str,
        *,
        expected_revision: int,
        ordered_ids: list[str],
    ) -> QueueSnapshot:
        snapshot = self._store.reorder(
            session_id, expected_revision=expected_revision, ordered_ids=ordered_ids
        )
        await self._broadcast(snapshot)
        return snapshot

    async def cancel(
        self,
        session_id: str,
        item_id: str,
        *,
        expected_version: int | None = None,
    ) -> QueueSnapshot:
        item = self._store.item(session_id, item_id)
        snapshot = self._store.cancel(
            session_id, item_id, expected_version=expected_version
        )
        if item is not None and item.client_request_id and self._request_context is not None:
            try:
                await self._request_context.clear(session_id, item.client_request_id)
            except Exception:
                log.warning("failed to clear cancelled channel context for %s", session_id, exc_info=True)
        await self._broadcast(snapshot)
        return snapshot

    async def finish_claim(self, session_id: str, item_id: str) -> None:
        item = self._store.item(session_id, item_id)
        self._store.finish_claim(session_id, item_id)
        if item is not None and item.client_request_id and self._request_context is not None:
            try:
                await self._request_context.clear(session_id, item.client_request_id)
            except Exception:
                log.warning("failed to clear consumed channel context for %s", session_id, exc_info=True)

    async def recover_claim(self, item: QueuedMessage, error: BaseException, *, message: str | None = None) -> None:
        # A durable run_rejected resolves even an earlier uncertain submission.
        # A rejection of a retry's new send does not resolve its previous send.
        rejected = isinstance(error, RunRejectedError) or (
            item.error is None and not isinstance(error, (RunAcceptedError, asyncio.CancelledError))
        )
        message = message or ("消息未能开始，请稍后重试" if rejected else "暂时无法确认消息是否已送达，正在重试")
        snapshot, changed = await run_sync_cancellation_safe(
            self._store.recover_attempt, item, error=message, rejected=rejected,
        )
        if changed and rejected:
            snapshot = await run_sync_cancellation_safe(
                self._store.set_paused, item.session_id, paused=True,
                reason=PAUSE_REASON_RUN_FAILED, only_if_active=True,
            )
        await self._broadcast(snapshot)

    async def append_notification(self, session_id: str, message: str) -> None:
        """A notification has a durable owner before checking the current run."""
        request_id = "notification:" + uuid.uuid4().hex
        snapshot = await run_sync_cancellation_safe(
            self._store.enqueue, session_id, message, client_request_id=request_id,
        )
        item = next(item for item in snapshot.items if item.client_request_id == request_id)
        await self._broadcast(snapshot)
        try:
            await self.deliver(session_id, item.id, expected_version=item.version)
        except QueueConflict:
            # The previously observed run can end, or a different run can win
            # admission. The same row then goes through normal queue dispatch.
            self.request_dispatch(session_id)
        except Exception:
            log.warning("notification retained for retry: session=%s item=%s", session_id, item.id, exc_info=True)
            self.request_dispatch(session_id)

    async def _send_attempt(self, item: QueuedMessage) -> None:
        assert self._input_sender is not None and item.target_run_id is not None
        try:
            await self._input_sender(item.session_id, item.target_run_id, item.id, item.content)
        except BaseException as error:
            # An explicit refusal of the first send proves no command exists.
            # After an uncertain send, keep the payload immutable on every retry.
            rejected = isinstance(error, RunDeliveryRejected) and item.error is None
            snapshot, _ = await run_sync_cancellation_safe(
                self._store.recover_attempt, item,
                error=("消息未能送达，请重试" if rejected else "暂时无法确认消息是否已送达，正在重试"),
                rejected=rejected,
            )
            await self._broadcast(snapshot)
            raise

    async def deliver(
        self,
        session_id: str,
        item_id: str,
        *,
        expected_version: int,
    ) -> QueueSnapshot:
        """立即补充：把等待消息交给当前运行，不停止任务、不另起一轮。"""
        run_id = (await self._run_id_resolver(session_id) if self._run_id_resolver is not None
                  else active_chat_run_id(session_id))
        if run_id is None and (self._run_id_resolver is not None or not await self.is_run_active(session_id)):
            raise QueueConflict(
                "当前没有正在执行的任务，无法立即补充",
                await asyncio.to_thread(self._store.snapshot, session_id),
            )
        item = await asyncio.to_thread(self._store.item, session_id, item_id)
        if item is not None and item.client_request_id:
            prepared = await asyncio.to_thread(self._store.prepared_request, session_id, item.client_request_id)
            if cast(dict[str, object], prepared.get("options", {})).get("context_attachments"):
                raise QueueConflict("带资料的消息需要在下一轮单独处理，不能立即补充", await asyncio.to_thread(self._store.snapshot, session_id))
        if item is not None and item.client_request_id and self._request_context is not None:
            if await self._request_context.exists(session_id, item.client_request_id):
                raise QueueConflict(
                    "这条渠道消息需要在下一轮单独处理，不能立即补充",
                    await asyncio.to_thread(self._store.snapshot, session_id),
                )

        async def commit_and_send() -> QueueSnapshot:
            snapshot = await asyncio.to_thread(
                self._store.deliver, session_id, item_id,
                expected_version=expected_version, target_run_id=run_id,
            )
            if self._input_sender is not None and run_id is not None:
                assert item is not None  # The versioned transition succeeded.
                delivered = replace(item, status=STATUS_DELIVERING, target_run_id=run_id,
                                    version=item.version + 1, error=None)
                # Keep the attempt descriptor frozen even if a receipt races us.
                # Queue ID is the deduplication key, never Redis enqueue success.
                await self._send_attempt(delivered)
            await self._broadcast(snapshot)
            return snapshot

        # A cancelled thread await can still commit delivering. Finish sending
        # or recording its retryable failure before releasing the producer.
        return await run_async_cancellation_safe(commit_and_send())

    async def pause(self, session_id: str, *, reason: str) -> QueueSnapshot:
        snapshot = self._store.set_paused(session_id, paused=True, reason=reason)
        await self._broadcast(snapshot)
        return snapshot

    async def pause_if_active(self, session_id: str, *, reason: str) -> QueueSnapshot:
        """只在还有等待条目时暂停：空队列的正常停止不该显示成"已暂停"。"""
        snapshot = self._store.set_paused(
            session_id, paused=True, reason=reason, only_if_active=True
        )
        if snapshot.paused and snapshot.pause_reason == reason:
            await self._broadcast(snapshot)
        return snapshot

    async def resume(self, session_id: str, *, dispatch: bool = True) -> QueueSnapshot:
        snapshot = self._store.set_paused(session_id, paused=False, reason=None)
        await self._broadcast(snapshot)
        if dispatch:
            self.request_dispatch(session_id)
        return snapshot

    # —— 调度 ——

    def request_dispatch(self, session_id: str) -> None:
        """请求一次"空闲就启动下一条"的尝试。同步调用点也可安全调用。"""
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        task = loop.create_task(self._dispatch(session_id))
        self._dispatch_tasks.add(task)
        task.add_done_callback(self._dispatch_tasks.discard)

    async def _dispatch(self, session_id: str) -> None:
        try:
            if self._dispatch_router is not None and await self._dispatch_router(session_id):
                return
            await self.dispatch_next(session_id)
        except Exception:
            log.warning("queue dispatch failed for %s", session_id, exc_info=True)

    async def dispatch_next(self, session_id: str) -> QueuedMessage | None:
        """队列未暂停且会话空闲时，领取并启动顺序最前的一条等待消息。"""
        if session_id in self._dispatching:
            return None
        self._dispatching.add(session_id)
        try:
            return await self._dispatch_next(session_id)
        finally:
            self._dispatching.discard(session_id)

    async def _dispatch_next(self, session_id: str) -> QueuedMessage | None:
        # Maintenance invokes this at its existing cadence. Reconcile first so
        # receipts settle accepted work before any failed attempt is retried.
        if self._receipt_reconciler is not None:
            await self._receipt_reconciler(session_id)
        failed = await asyncio.to_thread(self._store.failed_attempts, session_id)
        if self._input_sender is not None:
            for previous in failed:
                if previous.status != STATUS_DELIVERING or previous.target_run_id is None:
                    continue
                retry = await run_sync_cancellation_safe(self._store.retry_failed_attempt, previous)
                if retry is not None:
                    try:
                        await self._send_attempt(retry)
                    except Exception:
                        log.warning("supplement retry deferred: session=%s item=%s", session_id, retry.id, exc_info=True)
        if self._run_starter is None:
            return None
        if self._store.is_paused(session_id):
            return None
        if await self.is_run_active(session_id):
            return None
        item = None
        for previous in failed:
            if previous.status == STATUS_CLAIMED:
                item = await run_sync_cancellation_safe(self._store.retry_failed_attempt, previous)
                if item is not None:
                    break
        if item is None:
            item = self._store.claim_next(session_id)
        if item is None:
            return None
        try:
            await self._broadcast(self._store.snapshot(session_id))
            if self._store.is_paused(session_id):
                self._store.recover_attempt(item, error="", rejected=item.error is None)
                await self._broadcast(self._store.snapshot(session_id))
                return None
            prepared = (
                await asyncio.to_thread(self._store.prepared_request, session_id, item.client_request_id)
                if item.client_request_id else {}
            )
            result = await self._run_starter(
                None,
                {
                    "session_id": session_id,
                    "message": item.content,
                    **cast(dict[str, object], prepared.get("options", {})),
                    **(
                        {"client_request_id": item.client_request_id}
                        if item.client_request_id
                        else {}
                    ),
                },
                queued_item=item,
            )
        except asyncio.CancelledError:
            await self.recover_claim(item, asyncio.CancelledError())
            self._store.set_paused(session_id, paused=True, reason=PAUSE_REASON_USER_STOP)
            raise
        except Exception as exc:
            log.warning(
                "failed to start queued message for %s", session_id, exc_info=True
            )
            await self.recover_claim(item, exc)
            return None
        if isinstance(result, dict) and result.get("status") == "accepted":
            return item
        # 没启动起来：把条目退回等待，不能让等待消息消失。
        reason = ""
        if isinstance(result, dict):
            reason = str(result.get("message") or "")
        if not reason:
            # ``chat:send`` 在会话已被占用时返回 None：这是并发争用，不是失败，
            # 不暂停队列——占用方结束时还会再触发一次调度。
            snapshot, _ = self._store.recover_attempt(item, error="", rejected=item.error is None)
            await self._broadcast(snapshot)
            return None
        await self.recover_claim(item, RuntimeError("queue admission did not complete"), message=reason)
        return None

    async def on_run_finished(
        self,
        session_id: str,
        *,
        run_id: str | None,
        status: str | None,
    ) -> None:
        """运行收尾：未被接收的补充退回等待，然后按终态决定是否接续下一条。"""
        if self._receipt_reconciler is not None:
            await self._receipt_reconciler(session_id)
        snapshot = self._store.release_deliveries(session_id, run_id)
        if status in ("interrupted", "failed") or status is None:
            reason = (
                PAUSE_REASON_USER_STOP if status == "interrupted"
                else PAUSE_REASON_RUN_FAILED if status == "failed"
                else PAUSE_REASON_RUN_UNKNOWN
            )
            await self.pause_if_active(session_id, reason=reason)
            return
        if snapshot.items or snapshot.paused:
            await self._broadcast(snapshot)
        if status == "completed":
            self.request_dispatch(session_id)
            return
        # ``paused``（等待用户回答）等中间状态不接续也不暂停。

    # —— 启动恢复与会话删除 ——

    async def recover_after_restart(self, *, retained_only: bool = False) -> int:
        """服务重启后的恢复：保留等待消息与暂停状态，不自动续跑。

        重启前``delivering``的条目无法确认是否已被接收，退回等待并保持暂停，
        由用户决定是否继续。
        """
        sessions = await asyncio.to_thread(self._store.recoverable_session_ids, retained_only=retained_only)
        for session_id in sessions:
            if await self.is_run_active(session_id):
                # The run survives server restarts. Keep in-flight deliveries
                # bound to their original run until the consumer sees receipts.
                continue
            if self._receipt_reconciler is not None:
                await self._receipt_reconciler(session_id)
            self._store.release_deliveries(session_id, run_id=None)
            self._store.release_claimed(session_id)
            self._store.set_paused(
                session_id,
                paused=True,
                reason=PAUSE_REASON_SERVER_RESTART,
                only_if_active=True,
            )
        return len(sessions)

    async def delete_session_queue(self, session_id: str) -> int:
        return self._store.delete_session(session_id)


def _is_replay_state(encoded: str | None) -> bool:
    try:
        value = json.loads(encoded or "null")
        return isinstance(value, dict) and value.get("status") == "replay"
    except (json.JSONDecodeError, TypeError):
        return False
