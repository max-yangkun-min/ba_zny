"""Workspace-level learning memory——SQLAlchemy ORM，双 SQLite/PG。"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
import threading
from collections.abc import Sequence
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, cast

import sqlalchemy as sa
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from blade_agent.core.protocols.llm import LLMClient
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.core.tracing import TRACE_SOURCE_HEADER, build_trace_headers, extract_trace_context

from .. import db
from ..db_models import Base, MemoryRow
from ..llm import LLMProfile, OpenAICompatLLMClient

logger = logging.getLogger(__name__)


class _Sentinel:
    """Sentinel to distinguish 'not provided' from None."""


_UNSET = _Sentinel()

# 单条记忆内容的长度上限。写入侧（记忆管理智能体、REST 接口）和记忆页都按这个值校验。
MEMORY_CONTENT_MAX_LENGTH = 1000

_MEMORY_REQUEST_KEYWORDS = re.compile(
    r"记下|记住|记录|remember|偏好|喜欢用|习惯用|而非|而不是|优先用"
)
_EXTRACTION_SYSTEM_PROMPT = """\
你是一个经验提取助手。分析对话记录，提取两类可复用的经验：

1. **feedback**（用户反馈）：用户纠正了 agent 的错误理解、指出了正确的业务流程、表达了偏好或约束。
2. **experience**（试错经验）：agent 尝试了多种工具调用方式后找到了有效路径。

返回一个 JSON 数组，每个元素包含 type 和 content 字段。
- 只提取对未来会话有价值的通用经验
- 如果没有值得提取的经验，返回 []
- 每条 content 控制在 50 词以内，用中文描述
- 最多提取 5 条
"""

_ALL_COLUMNS = (
    MemoryRow.id,
    MemoryRow.type,
    MemoryRow.content,
    MemoryRow.source_session,
    MemoryRow.user_id,
    MemoryRow.skill_name,
    MemoryRow.created_at,
    MemoryRow.hit_count,
    MemoryRow.last_hit_at,
    MemoryRow.updated_at,
    MemoryRow.disabled,
    MemoryRow.record_type,
    MemoryRow.scope,
    MemoryRow.owner,
    MemoryRow.topic,
    MemoryRow.mem0_id,
    MemoryRow.superseded_by,
    MemoryRow.write_reason,
)


def _row_to_dict(row: Any) -> dict[str, Any]:
    return {
        "id": row[0],
        "type": row[1],
        "content": row[2],
        "source_session": row[3],
        "user_id": row[4],
        "skill_name": row[5],
        "created_at": row[6],
        "hit_count": row[7],
        "last_hit_at": row[8],
        "updated_at": row[9],
        "disabled": row[10],
        "record_type": row[11],
        "scope": row[12],
        "owner": row[13],
        "topic": row[14],
        "mem0_id": row[15],
        "superseded_by": row[16],
        "write_reason": row[17],
    }


def _score(hit_count: int | None, last_hit_at: str | None, created_at: str) -> float:
    """打分公式与原 SQL 片段 ``_SCORE_SQL`` 等价（原用 SQLite 的
    ``julianday()``/标量 ``MIN`` 不可移植，改 Python 侧计算，见 02 §5.2）。"""
    now = datetime.now(timezone.utc)
    hit_component = min(hit_count or 0, 5) / 5.0 * 0.4
    created_dt = datetime.fromisoformat(str(created_at))
    age_days = (now - created_dt).total_seconds() / 86400.0
    if last_hit_at is not None:
        last_hit_dt = datetime.fromisoformat(str(last_hit_at))
        recency_days = (now - last_hit_dt).total_seconds() / 86400.0
        recency_component = (1.0 - min(recency_days, 30.0) / 30.0) * 0.35
        age_component = (1.0 - min(age_days, 90.0) / 90.0) * 0.25
        return hit_component + recency_component + age_component
    age_component = (1.0 - min(age_days, 90.0) / 90.0) * 0.6
    return hit_component + age_component


class MemoryStore:
    """SQLite/PG-backed memory store."""

    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
        self._db_path = db_path
        self._lock = threading.Lock()
        if conn is not None:
            # 兼容旧测试直接摸 store._conn/_lock 做原始 SQL 断言：StaticPool 的
            # creator 每次都返回同一个 conn 对象，跟 ORM session 操作的是同一条
            # 连接/同一份事务状态，二者读写一致。
            self._conn = conn
            engine = sa.create_engine(
                "sqlite://", creator=lambda: conn, poolclass=StaticPool, future=True
            )
            Base.metadata.create_all(engine, checkfirst=True)
            self._sessionmaker = sessionmaker(
                bind=engine, autoflush=False, expire_on_commit=False, future=True
            )
        else:
            self._sessionmaker = db.get_sessionmaker(db_path)
            if db.is_sqlite(db_path):
                self._ensure_sqlite_legacy_columns()

    def _ensure_sqlite_legacy_columns(self) -> None:
        engine = db.get_engine(self._db_path)
        with engine.begin() as conn:
            cols = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(memories)")}
            for name, decl in (
                ("skill_name", "TEXT"),
                ("last_hit_at", "TEXT"),
                ("updated_at", "TEXT"),
                ("disabled", "INTEGER DEFAULT 0"),
                ("record_type", "TEXT DEFAULT 'memory'"),
                ("scope", "TEXT"),
                ("owner", "TEXT"),
                ("topic", "TEXT"),
                ("mem0_id", "TEXT"),
                ("superseded_by", "INTEGER"),
                ("write_reason", "TEXT"),
            ):
                if name not in cols:
                    conn.exec_driver_sql(f"ALTER TABLE memories ADD COLUMN {name} {decl}")
            needs_backfill = conn.exec_driver_sql(
                "SELECT COUNT(*) FROM memories "
                "WHERE record_type IS NULL OR scope IS NULL OR owner IS NULL"
            ).fetchone()
            if needs_backfill is not None and int(needs_backfill[0]) > 0:
                conn.exec_driver_sql(
                    """
                    UPDATE memories
                    SET
                        record_type = CASE
                            WHEN skill_name IS NOT NULL THEN 'skill_comment'
                            ELSE COALESCE(record_type, 'memory')
                        END,
                        scope = CASE
                            WHEN skill_name IS NOT NULL THEN 'skill_comment'
                            ELSE COALESCE(scope, 'user')
                        END,
                        owner = CASE
                            WHEN skill_name IS NOT NULL THEN COALESCE(owner, skill_name)
                            ELSE COALESCE(owner, user_id, '')
                        END
                    WHERE record_type IS NULL OR scope IS NULL OR owner IS NULL
                    """
                )

    # ------------------------------------------------------------------

    def add(
        self,
        type: str,
        content: str,
        source_session: str,
        user_id: str | None = None,
        skill_name: str | None = None,
        record_type: str | None = None,
        scope: str | None = None,
        owner: str | None = None,
        topic: str | None = None,
        mem0_id: str | None = None,
        write_reason: str | None = None,
    ) -> int:
        now = datetime.now(timezone.utc).isoformat()
        effective_record_type = record_type or ("skill_comment" if skill_name else "memory")
        effective_scope = scope or ("skill_comment" if skill_name else "user")
        effective_owner = owner if owner is not None else skill_name or user_id or ""
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.insert(MemoryRow).values(
                    type=type,
                    content=content,
                    source_session=source_session,
                    user_id=user_id,
                    skill_name=skill_name,
                    created_at=now,
                    record_type=effective_record_type,
                    scope=effective_scope,
                    owner=effective_owner,
                    topic=topic,
                    mem0_id=mem0_id,
                    write_reason=write_reason,
                )
            )
            s.commit()
            row_id = int(db.inserted_pk(result)[0])
            self._evict_locked(s, user_id)
        return row_id

    def list_recent(
        self,
        user_id: str | None = None,
        skill_name: str | None = None,
        limit: int = 20,
        *,
        skill_only: bool = False,
    ) -> list[dict[str, Any]]:
        """Query recent memories.

        Args:
            skill_only: When True and skill_name is set, only return memories
                with that exact skill_name (excluding general/NULL memories).
                Default False preserves the legacy behavior of including both
                skill-scoped and general memories.
        """
        conditions: list[Any] = []
        if user_id:
            conditions.append(sa.or_(MemoryRow.user_id == user_id, MemoryRow.user_id.is_(None)))
        else:
            conditions.append(MemoryRow.user_id.is_(None))
        if skill_name:
            if skill_only:
                conditions.append(MemoryRow.skill_name == skill_name)
            else:
                conditions.append(
                    sa.or_(MemoryRow.skill_name == skill_name, MemoryRow.skill_name.is_(None))
                )
        else:
            conditions.append(MemoryRow.skill_name.is_(None))
        cols = (
            MemoryRow.id,
            MemoryRow.type,
            MemoryRow.content,
            MemoryRow.source_session,
            MemoryRow.user_id,
            MemoryRow.skill_name,
            MemoryRow.created_at,
            MemoryRow.hit_count,
        )
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*cols)
                .where(*conditions)
                .order_by(MemoryRow.created_at.desc())
                .limit(limit)
            ).all()
        return [
            {
                "id": row[0],
                "type": row[1],
                "content": row[2],
                "source_session": row[3],
                "user_id": row[4],
                "skill_name": row[5],
                "created_at": row[6],
                "hit_count": row[7],
            }
            for row in rows
        ]

    def _query_with_score(
        self,
        s: Session,
        *,
        user_condition: Any,
        skill_condition: Any,
        limit: int,
    ) -> list[dict[str, Any]]:
        """取候选行后在 Python 侧算分排序（原 SQL 打分片段见 ``_score``）。"""
        cols = (
            MemoryRow.id,
            MemoryRow.type,
            MemoryRow.content,
            MemoryRow.source_session,
            MemoryRow.user_id,
            MemoryRow.skill_name,
            MemoryRow.created_at,
            MemoryRow.hit_count,
            MemoryRow.last_hit_at,
            MemoryRow.updated_at,
            MemoryRow.disabled,
        )
        rows = s.execute(
            sa.select(*cols).where(
                user_condition, skill_condition, MemoryRow.disabled.is_(False)
            )
        ).all()
        scored = [
            (
                _score(row[7], row[8], row[6]),
                {
                    "id": row[0],
                    "type": row[1],
                    "content": row[2],
                    "source_session": row[3],
                    "user_id": row[4],
                    "skill_name": row[5],
                    "created_at": row[6],
                    "hit_count": row[7],
                    "last_hit_at": row[8],
                    "updated_at": row[9],
                    "disabled": row[10],
                },
            )
            for row in rows
        ]
        scored.sort(key=lambda item: item[0], reverse=True)
        result = []
        for score, item in scored[:limit]:
            item["score"] = score
            result.append(item)
        return result

    def list_for_injection(
        self,
        *,
        user_id: str | None,
        skill_name: str | None,
        limit: int = 20,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """Return (skill_memories, general_memories) sorted by composite score.

        Skill memories and general memories are queried separately so that
        general memories cannot crowd out skill memories via LIMIT.  Each
        set is internally sorted by the composite relevance score.
        """
        if user_id:
            user_condition = sa.or_(MemoryRow.user_id == user_id, MemoryRow.user_id.is_(None))
        else:
            user_condition = MemoryRow.user_id.is_(None)

        with self._lock, self._sessionmaker() as s:
            skill_memories: list[dict[str, Any]] = []
            if skill_name:
                skill_memories = self._query_with_score(
                    s,
                    user_condition=user_condition,
                    skill_condition=MemoryRow.skill_name == skill_name,
                    limit=limit,
                )

            remaining = limit - len(skill_memories)
            general_memories: list[dict[str, Any]] = []
            if remaining > 0:
                general_memories = self._query_with_score(
                    s,
                    user_condition=user_condition,
                    skill_condition=MemoryRow.skill_name.is_(None),
                    limit=remaining,
                )

        return skill_memories, general_memories

    def increment_hit_count(self, ids: list[int]) -> None:
        if not ids:
            return
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(cast(sa.Table, MemoryRow.__table__))
                .where(MemoryRow.id.in_(ids))
                .values(hit_count=MemoryRow.hit_count + 1, last_hit_at=now)
            )
            s.commit()

    def count(self) -> int:
        with self._lock, self._sessionmaker() as s:
            value = s.execute(sa.select(sa.func.count()).select_from(MemoryRow)).scalar_one()
        return int(value)

    def find_dedupe_candidates(
        self,
        *,
        user_id: str | None,
        skill_name: str | None,
        type: str,
        limit: int = 100,
    ) -> list[dict[str, Any]]:
        """Return candidate memories for deduplication.

        Filters by user_id + skill_name + type boundary.  Only active
        (``disabled = 0``) memories are returned.  Results are ordered by
        ``created_at DESC`` — no scoring involved, keeping this query
        decoupled from the injection ranking.
        """
        conditions: list[Any] = []
        conditions.append(MemoryRow.user_id == user_id if user_id is not None else MemoryRow.user_id.is_(None))
        conditions.append(
            MemoryRow.skill_name == skill_name if skill_name is not None else MemoryRow.skill_name.is_(None)
        )
        conditions.append(MemoryRow.type == type)
        conditions.append(MemoryRow.disabled.is_(False))
        cols = (
            MemoryRow.id,
            MemoryRow.type,
            MemoryRow.content,
            MemoryRow.source_session,
            MemoryRow.user_id,
            MemoryRow.skill_name,
            MemoryRow.created_at,
            MemoryRow.hit_count,
            MemoryRow.last_hit_at,
            MemoryRow.updated_at,
            MemoryRow.disabled,
        )
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*cols)
                .where(*conditions)
                .order_by(MemoryRow.created_at.desc())
                .limit(limit)
            ).all()

        return [
            {
                "id": row[0],
                "type": row[1],
                "content": row[2],
                "source_session": row[3],
                "user_id": row[4],
                "skill_name": row[5],
                "created_at": row[6],
                "hit_count": row[7],
                "last_hit_at": row[8],
                "updated_at": row[9],
                "disabled": row[10],
            }
            for row in rows
        ]

    def update_content(self, id: int, content: str) -> bool:
        """Update content and set updated_at. Preserves created_at, hit_count, last_hit_at."""
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(MemoryRow).where(MemoryRow.id == id).values(content=content, updated_at=now)
            )
            s.commit()
            return db.rowcount(result) > 0

    def supersede(
        self,
        id: int,
        *,
        superseded_by: int,
        user_id: str | None,
        include_all_users: bool = False,
    ) -> bool:
        """Disable a memory row and mark which new row superseded it."""
        now = datetime.now(timezone.utc).isoformat()
        conditions: list[Any] = [MemoryRow.id == id]
        if not include_all_users:
            conditions.append(
                MemoryRow.user_id == user_id if user_id is not None else MemoryRow.user_id.is_(None)
            )
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(MemoryRow)
                .where(*conditions)
                .values(disabled=True, superseded_by=superseded_by, updated_at=now)
            )
            s.commit()
            return db.rowcount(result) > 0

    # ------------------------------------------------------------------
    # CRUD for user-facing management
    # ------------------------------------------------------------------

    def get(self, id: int, *, user_id: str | None) -> dict[str, Any] | None:
        """Get a single memory by id, scoped to user_id."""
        user_condition = MemoryRow.user_id == user_id if user_id is not None else MemoryRow.user_id.is_(None)
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_ALL_COLUMNS).where(MemoryRow.id == id, user_condition)
            ).first()
        return _row_to_dict(row) if row else None

    def get_by_scope_owner(self, id: int, *, scope: str, owner: str) -> dict[str, Any] | None:
        """Get a memory by id only when it belongs to the expected shared bucket."""
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_ALL_COLUMNS).where(
                    MemoryRow.id == id,
                    MemoryRow.record_type == "memory",
                    MemoryRow.scope == scope,
                    MemoryRow.owner == owner,
                )
            ).first()
        return _row_to_dict(row) if row else None

    def update(
        self,
        id: int,
        *,
        user_id: str | None,
        content: str | None = None,
        type: str | None = None,
        skill_name: str | _Sentinel = _UNSET,
        disabled: int | None = None,
        record_type: str | None = None,
        scope: str | None = None,
        owner: str | None = None,
        topic: str | None = None,
        mem0_id: str | None | _Sentinel = _UNSET,
        write_reason: str | None = None,
    ) -> bool:
        """Update memory fields. All writes are scoped to user_id.

        Only provided (non-None / non-sentinel) fields are updated.
        Always refreshes updated_at.
        """
        values: dict[str, Any] = {}
        if content is not None:
            values["content"] = content
        if type is not None:
            values["type"] = type
        if not isinstance(skill_name, _Sentinel):
            values["skill_name"] = skill_name
        if disabled is not None:
            values["disabled"] = bool(disabled)
        for field, value in (
            ("record_type", record_type),
            ("scope", scope),
            ("owner", owner),
            ("topic", topic),
            ("write_reason", write_reason),
        ):
            if value is not None:
                values[field] = value
        if not isinstance(mem0_id, _Sentinel):
            values["mem0_id"] = mem0_id
        if not values:
            return False
        values["updated_at"] = datetime.now(timezone.utc).isoformat()
        user_condition = MemoryRow.user_id == user_id if user_id is not None else MemoryRow.user_id.is_(None)
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(MemoryRow).where(MemoryRow.id == id, user_condition).values(**values)
            )
            s.commit()
            return db.rowcount(result) > 0

    def delete(self, id: int, *, user_id: str) -> bool:
        """Delete a single memory, scoped to user_id."""
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(MemoryRow).where(MemoryRow.id == id, MemoryRow.user_id == user_id)
            )
            s.commit()
            return db.rowcount(result) > 0

    def batch_delete(self, ids: list[int], *, user_id: str) -> int:
        """Delete multiple memories, scoped to user_id. Returns deleted count."""
        if not ids:
            return 0
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(MemoryRow).where(MemoryRow.id.in_(ids), MemoryRow.user_id == user_id)
            )
            s.commit()
            return db.rowcount(result)

    def batch_update_disabled(
        self, ids: list[int], *, user_id: str, disabled: int,
    ) -> int:
        """Enable or disable multiple memories. Returns updated count."""
        if not ids:
            return 0
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(cast(sa.Table, MemoryRow.__table__))
                .where(MemoryRow.id.in_(ids), MemoryRow.user_id == user_id)
                .values(disabled=bool(disabled), updated_at=now)
            )
            s.commit()
            return db.rowcount(result)

    def list_page(
        self,
        user_id: str | None,
        *,
        include_all_users: bool = False,
        shared_scopes: Sequence[str] = (),
        skill_name: str | _Sentinel = _UNSET,
        type: str | None = None,
        record_type: str | None = None,
        scope: str | None = None,
        owner: str | None = None,
        topic: str | None = None,
        keyword: str | None = None,
        status: str | None = None,
        offset: int = 0,
        limit: int = 20,
    ) -> tuple[list[dict[str, Any]], int]:
        """Paginated listing with filters. Returns (items, total).

        Args:
            skill_name: Filter by skill. Pass None to match general-only,
                pass a string to match that skill. Omit (sentinel) for all.
            shared_scopes: Scopes that everyone can read regardless of who
                wrote them (role / skill memories are shared by design).
            status: 'active' (disabled=0), 'disabled' (disabled=1), or None (all).
        """
        conditions: list[Any] = []
        if not include_all_users:
            own_rows = (
                MemoryRow.user_id.is_(None) if user_id is None else MemoryRow.user_id == user_id
            )
            if shared_scopes:
                # 角色记忆和技能记忆是公共的：谁写的都会被召回，那就得谁都能查看。
                # 否则用户在对话里看到「参考了历史经验」，点进记忆页却是 0 条。
                own_rows = sa.or_(own_rows, MemoryRow.scope.in_(tuple(shared_scopes)))
            conditions.append(own_rows)
        if not isinstance(skill_name, _Sentinel):
            conditions.append(
                MemoryRow.skill_name.is_(None) if skill_name is None else MemoryRow.skill_name == skill_name
            )
        if type is not None:
            conditions.append(MemoryRow.type == type)
        if record_type is not None:
            conditions.append(MemoryRow.record_type == record_type)
        if scope is not None:
            conditions.append(MemoryRow.scope == scope)
        if owner is not None:
            conditions.append(MemoryRow.owner == owner)
        if topic is not None:
            conditions.append(MemoryRow.topic == topic)
        if keyword:
            conditions.append(MemoryRow.content.like(f"%{_escape_like(keyword)}%", escape="\\"))
        if status == "active":
            conditions.append(MemoryRow.disabled.is_(False))
        elif status == "disabled":
            conditions.append(MemoryRow.disabled.is_(True))

        with self._lock, self._sessionmaker() as s:
            total = s.execute(
                sa.select(sa.func.count()).select_from(MemoryRow).where(*conditions)
            ).scalar_one()

            rows = s.execute(
                sa.select(*_ALL_COLUMNS)
                .where(*conditions)
                .order_by(MemoryRow.created_at.desc())
                .limit(limit)
                .offset(offset)
            ).all()

        return [_row_to_dict(r) for r in rows], int(total)

    def list_active_memory_candidates(
        self,
        *,
        user_id: str | None,
        scope: str,
        owner: str,
        limit: int,
    ) -> list[dict[str, Any]]:
        conditions: list[Any] = [
            MemoryRow.record_type == "memory",
            MemoryRow.scope == scope,
            MemoryRow.owner == owner,
            MemoryRow.disabled.is_(False),
        ]
        if scope == "user":
            conditions.append(
                MemoryRow.user_id.is_(None) if user_id is None else MemoryRow.user_id == user_id
            )
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_ALL_COLUMNS)
                .where(*conditions)
                .order_by(MemoryRow.created_at.desc())
                .limit(limit)
            ).all()
        return [_row_to_dict(r) for r in rows]

    _EVICTION_LIMIT = 100

    def evict(self, user_id: str | None) -> int:
        with self._lock, self._sessionmaker() as s:
            return self._evict_locked(s, user_id)

    def _evict_locked(self, s: Session, user_id: str | None) -> int:
        """Evict low-scoring active memories exceeding the per-bucket limit.

        Only ``disabled = 0`` memories participate in eviction. Disabled
        memories are preserved unconditionally.

        Returns the number of deleted rows. 调用方需持有 ``self._lock``。
        """
        user_condition = MemoryRow.user_id == user_id if user_id is not None else MemoryRow.user_id.is_(None)

        total = s.execute(
            sa.select(sa.func.count())
            .select_from(MemoryRow)
            .where(user_condition, MemoryRow.disabled.is_(False))
        ).scalar_one()

        if total <= self._EVICTION_LIMIT:
            return 0

        candidates = s.execute(
            sa.select(MemoryRow.id, MemoryRow.hit_count, MemoryRow.last_hit_at, MemoryRow.created_at).where(
                user_condition, MemoryRow.disabled.is_(False)
            )
        ).all()
        scored = sorted(
            candidates, key=lambda row: _score(row[1], row[2], row[3]), reverse=True
        )
        keep_ids = {row[0] for row in scored[: self._EVICTION_LIMIT]}

        result = s.execute(
            sa.delete(MemoryRow).where(
                user_condition, MemoryRow.disabled.is_(False), MemoryRow.id.notin_(keep_ids)
            )
        )
        s.commit()
        deleted = db.rowcount(result)
        if deleted:
            logger.info(
                "[Memory:淘汰] user=%s 淘汰 %d 条（保留 %d）",
                user_id, deleted, self._EVICTION_LIMIT,
            )
        return deleted


def has_explicit_memory_request(messages: list[dict[str, Any]]) -> bool:
    """Return True when the current interaction explicitly asks to remember something."""
    for message in messages:
        if message.get("role") != "user":
            continue
        content = message.get("content", "")
        if isinstance(content, str) and _MEMORY_REQUEST_KEYWORDS.search(content):
            return True
    return False


def _serialize_messages(messages: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for message in messages:
        role = message.get("role", "unknown")
        content = message.get("content", "")
        if role == "user":
            lines.append(f"[用户]: {content}")
        elif role == "assistant":
            if content:
                lines.append(f"[助手]: {content}")
            for tool_call in message.get("tool_calls", []):
                function = tool_call.get("function", {})
                arguments = function.get("arguments", "")
                if len(arguments) > 200:
                    arguments = arguments[:200] + "..."
                lines.append(f"[助手调用 {function.get('name', '?')}({arguments})]")
        elif role == "tool":
            result = content if isinstance(content, str) else str(content)
            if len(result) > 500:
                result = result[:500] + "..."
            lines.append(f"[工具结果]: {result}")
    return "\n".join(lines)


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", r"\%").replace("_", r"\_")


def _strip_code_fences(raw: str) -> str:
    raw = raw.strip()
    if not raw.startswith("```"):
        return raw
    lines = [line for line in raw.split("\n") if not line.strip().startswith("```")]
    return "\n".join(lines).strip()


def _format_memory_item(memory: dict[str, Any]) -> str:
    skill_name = memory.get("skill_name")
    if skill_name:
        return f"- [{skill_name}] {memory['content']}"
    return f"- {memory['content']}"


def format_for_injection(memories: list[dict[str, Any]]) -> str:
    feedback = [memory for memory in memories if memory["type"] == "feedback"]
    experience = [memory for memory in memories if memory["type"] == "experience"]
    sections: list[str] = []
    if feedback:
        sections.append("## 用户反馈\n" + "\n".join(_format_memory_item(item) for item in feedback))
    if experience:
        sections.append("## 试错经验\n" + "\n".join(_format_memory_item(item) for item in experience))
    if not sections:
        return ""
    return (
        "<workspace-memory>\n"
        "以下是从过去会话中积累的经验，请在工作中参考：\n\n"
        + "\n\n".join(sections)
        + "\n</workspace-memory>"
    )


async def extract_memories(
    profile: LLMProfile,
    messages: list[dict[str, Any]],
    *,
    llm_client: LLMClient | None = None,
    trace_context: dict[str, str] | None = None,
) -> list[dict[str, str]]:
    conversation_text = _serialize_messages(messages)
    if not conversation_text.strip():
        return []

    client = llm_client or OpenAICompatLLMClient(profile)
    config = LLMRequestConfig(model=profile.model)
    trace_session_id, chat_run_id, _ = extract_trace_context(trace_context)
    headers = (
        build_trace_headers(
            trace_session_id,
            chat_run_id,
            "meta:memory",
            source=str((trace_context or {}).get(TRACE_SOURCE_HEADER, "ui")),
        )
        if trace_session_id and chat_run_id
        else None
    )
    from ..eval_headers import ROOT_AGENT_ID, merge_eval_headers
    config = config.with_extra_headers(
        merge_eval_headers(
            headers, trace_session_id,
            agent_id=ROOT_AGENT_ID, agent_kind="main", call_role="meta:memory",
        )
    )
    response = await client.complete(
        [
            {"role": "system", "content": _EXTRACTION_SYSTEM_PROMPT},
            {
                "role": "user",
                "content": f"<conversation>\n{conversation_text}\n</conversation>\n\n请提取可复用的经验。",
            },
        ],
        config=config,
    )
    raw = str(response.get("content", ""))
    logger.info("[Memory:LLM输出] %s", raw[:500])
    return _parse_extraction_response(raw)


def _parse_extraction_response(raw: str) -> list[dict[str, str]]:
    raw = _strip_code_fences(raw)

    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        match = re.search(r"\[.*\]", raw, re.DOTALL)
        if not match:
            return []
        try:
            data = json.loads(match.group())
        except json.JSONDecodeError:
            logger.warning("Failed to parse memory extraction response: %s", raw[:200])
            return []

    if not isinstance(data, list):
        return []
    valid: list[dict[str, str]] = []
    for item in data:
        if (
            isinstance(item, dict)
            and item.get("type") in {"feedback", "experience"}
            and isinstance(item.get("content"), str)
            and item["content"].strip()
        ):
            valid.append(
                {"type": str(item["type"]), "content": item["content"].strip()}
            )
    return valid[:5]


_DEDUPE_SYSTEM_PROMPT = """\
你是一个记忆去重助手。给定一组新提取的经验和一组已有的经验，判断每条新经验是否与某条已有经验重复。

重复的判断标准：两条经验描述的是同一个知识点、同一个教训、或同一条用户偏好，即使措辞不同。

对于每条新经验，返回一个 JSON 对象：
- `new_index`: 新经验在输入数组中的索引（从 0 开始）
- `duplicate`: 是否重复（true/false）
- `match_id`: 如果重复，匹配的已有经验的 id；如果不重复，为 null
- `merged_content`: 如果重复，合并后的内容（结合两条经验的信息，50 词以内，中文）；如果不重复，为 null

返回一个 JSON 数组，每条新经验对应一个结果。
"""


async def dedupe_memories(
    profile: LLMProfile,
    new_memories: list[dict[str, str]],
    candidates: list[dict[str, Any]],
    *,
    llm_client: LLMClient | None = None,
    trace_context: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Ask LLM to check new memories against existing candidates for duplicates.

    Returns a list of dicts with keys: new_index, duplicate, match_id, merged_content.
    On any failure, returns an empty list (caller should fallback to add).
    """
    if not new_memories or not candidates:
        return []

    new_text = json.dumps(
        [{"index": i, "type": m["type"], "content": m["content"]}
         for i, m in enumerate(new_memories)],
        ensure_ascii=False,
    )
    existing_text = json.dumps(
        [{"id": c["id"], "type": c["type"], "content": c["content"]}
         for c in candidates],
        ensure_ascii=False,
    )

    client = llm_client or OpenAICompatLLMClient(profile)
    config = LLMRequestConfig(model=profile.model)
    trace_session_id, chat_run_id, _ = extract_trace_context(trace_context)
    headers = (
        build_trace_headers(
            trace_session_id,
            chat_run_id,
            "meta:memory-dedupe",
            source=str((trace_context or {}).get(TRACE_SOURCE_HEADER, "ui")),
        )
        if trace_session_id and chat_run_id
        else None
    )
    from ..eval_headers import ROOT_AGENT_ID, merge_eval_headers
    config = config.with_extra_headers(
        merge_eval_headers(
            headers, trace_session_id,
            agent_id=ROOT_AGENT_ID, agent_kind="main", call_role="meta:memory",
        )
    )

    try:
        response = await client.complete(
            [
                {"role": "system", "content": _DEDUPE_SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": (
                        f"<new_memories>\n{new_text}\n</new_memories>\n\n"
                        f"<existing_memories>\n{existing_text}\n</existing_memories>\n\n"
                        "请判断每条新经验是否与已有经验重复。"
                    ),
                },
            ],
            config=config,
        )
    except Exception:
        logger.warning("[Memory:去重] LLM 调用失败，跳过去重", exc_info=True)
        return []

    raw = str(response.get("content", ""))
    logger.info("[Memory:去重LLM输出] %s", raw[:500])
    return _parse_dedupe_response(raw, len(new_memories))


def _parse_dedupe_response(
    raw: str, expected_count: int,
) -> list[dict[str, Any]]:
    """Parse dedupe LLM response into structured results."""
    raw = _strip_code_fences(raw)

    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        match = re.search(r"\[.*\]", raw, re.DOTALL)
        if not match:
            return []
        try:
            data = json.loads(match.group())
        except json.JSONDecodeError:
            logger.warning("[Memory:去重] 无法解析去重响应: %s", raw[:200])
            return []

    if not isinstance(data, list):
        return []

    valid: list[dict[str, Any]] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        try:
            new_index = int(item["new_index"])
            if new_index < 0 or new_index >= expected_count:
                continue
            result: dict[str, Any] = {
                "new_index": new_index,
                "duplicate": str(item.get("duplicate", False)).lower() in ("true", "1", "yes"),
                "match_id": item.get("match_id"),
                "merged_content": item.get("merged_content"),
            }
            if result["duplicate"] and (
                result["match_id"] is None or result["merged_content"] is None
            ):
                continue
            if result["duplicate"]:
                result["match_id"] = int(result["match_id"])
            valid.append(result)
        except (KeyError, ValueError, TypeError):
            continue

    return valid
