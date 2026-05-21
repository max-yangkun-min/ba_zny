"""Workspace-level learning memory."""

from __future__ import annotations

import json
import logging
import re
import sqlite3
import threading
from datetime import datetime, timezone
from typing import Any

from blade_agent.core.protocols.llm import LLMClient
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.core.tracing import build_trace_headers, extract_trace_context

from ..llm import LLMProfile, OpenAICompatLLMClient

logger = logging.getLogger(__name__)


class _Sentinel:
    """Sentinel to distinguish 'not provided' from None."""


_UNSET = _Sentinel()

_CORRECTION_KEYWORDS = re.compile(
    r"不对|错了|不是这样|应该是|改成|不要|换一种|别用|搞错|重新来|不行"
)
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
_MULTI_SKILL = "__MULTI__"


class MemoryStore:
    """SQLite-backed memory store."""

    def __init__(self, conn: sqlite3.Connection, lock: threading.Lock) -> None:
        self._conn = conn
        self._lock = lock
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS memories (
                id             INTEGER PRIMARY KEY AUTOINCREMENT,
                type           TEXT NOT NULL,
                content        TEXT NOT NULL,
                source_session TEXT NOT NULL,
                user_id        TEXT,
                skill_name     TEXT,
                created_at     TEXT NOT NULL,
                hit_count      INTEGER DEFAULT 0
            )
            """
        )
        for stmt in (
            "ALTER TABLE memories ADD COLUMN skill_name TEXT",
            "ALTER TABLE memories ADD COLUMN last_hit_at TEXT",
            "ALTER TABLE memories ADD COLUMN updated_at TEXT",
            "ALTER TABLE memories ADD COLUMN disabled INTEGER DEFAULT 0",
            "ALTER TABLE memories ADD COLUMN record_type TEXT DEFAULT 'memory'",
            "ALTER TABLE memories ADD COLUMN scope TEXT",
            "ALTER TABLE memories ADD COLUMN owner TEXT",
            "ALTER TABLE memories ADD COLUMN topic TEXT",
            "ALTER TABLE memories ADD COLUMN mem0_id TEXT",
            "ALTER TABLE memories ADD COLUMN superseded_by INTEGER",
            "ALTER TABLE memories ADD COLUMN write_reason TEXT",
        ):
            try:
                self._conn.execute(stmt)
            except sqlite3.OperationalError:
                pass
        self._conn.execute(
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
        self._conn.commit()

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
        with self._lock:
            cursor = self._conn.execute(
                "INSERT INTO memories (type, content, source_session, user_id, skill_name,"
                " created_at, record_type, scope, owner, topic, mem0_id, write_reason)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    type,
                    content,
                    source_session,
                    user_id,
                    skill_name,
                    now,
                    effective_record_type,
                    effective_scope,
                    effective_owner,
                    topic,
                    mem0_id,
                    write_reason,
                ),
            )
            self._conn.commit()
            row_id = int(cursor.lastrowid)
            self._evict_locked(user_id)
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
        with self._lock:
            if user_id:
                user_clause = "(user_id = ? OR user_id IS NULL)"
                user_params: tuple[object, ...] = (user_id,)
            else:
                user_clause = "user_id IS NULL"
                user_params = ()
            if skill_name:
                if skill_only:
                    skill_clause = "skill_name = ?"
                else:
                    skill_clause = "(skill_name = ? OR skill_name IS NULL)"
                skill_params: tuple[object, ...] = (skill_name,)
            else:
                skill_clause = "skill_name IS NULL"
                skill_params = ()
            rows = self._conn.execute(
                "SELECT id, type, content, source_session, user_id, skill_name, created_at, hit_count "
                f"FROM memories WHERE {user_clause} AND {skill_clause} "
                "ORDER BY created_at DESC LIMIT ?",
                (*user_params, *skill_params, limit),
            ).fetchall()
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

    # ------------------------------------------------------------------
    # Scoring SQL fragment shared by list_for_injection and evict
    # ------------------------------------------------------------------
    _SCORE_SQL = """
        CASE
            WHEN last_hit_at IS NOT NULL THEN
                (MIN(hit_count, 5) / 5.0) * 0.4
                + (1.0 - MIN((julianday('now') - julianday(last_hit_at)), 30) / 30.0) * 0.35
                + (1.0 - MIN((julianday('now') - julianday(created_at)), 90) / 90.0) * 0.25
            ELSE
                (MIN(hit_count, 5) / 5.0) * 0.4
                + (1.0 - MIN((julianday('now') - julianday(created_at)), 90) / 90.0) * 0.6
        END
    """

    def _query_with_score(
        self,
        *,
        user_clause: str,
        user_params: tuple[object, ...],
        skill_clause: str,
        skill_params: tuple[object, ...],
        limit: int,
    ) -> list[dict[str, Any]]:
        """Run a scored query and return dicts with all fields."""
        sql = (
            "SELECT id, type, content, source_session, user_id, skill_name,"
            " created_at, hit_count, last_hit_at, updated_at, disabled,"
            f" ({self._SCORE_SQL}) AS score"
            f" FROM memories WHERE {user_clause} AND {skill_clause}"
            " AND disabled = 0"
            " ORDER BY score DESC LIMIT ?"
        )
        rows = self._conn.execute(
            sql, (*user_params, *skill_params, limit)
        ).fetchall()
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
                "score": row[11],
            }
            for row in rows
        ]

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
        with self._lock:
            if user_id:
                user_clause = "(user_id = ? OR user_id IS NULL)"
                user_params: tuple[object, ...] = (user_id,)
            else:
                user_clause = "user_id IS NULL"
                user_params = ()

            skill_memories: list[dict[str, Any]] = []
            if skill_name:
                skill_memories = self._query_with_score(
                    user_clause=user_clause,
                    user_params=user_params,
                    skill_clause="skill_name = ?",
                    skill_params=(skill_name,),
                    limit=limit,
                )

            remaining = limit - len(skill_memories)
            general_memories: list[dict[str, Any]] = []
            if remaining > 0:
                general_memories = self._query_with_score(
                    user_clause=user_clause,
                    user_params=user_params,
                    skill_clause="skill_name IS NULL",
                    skill_params=(),
                    limit=remaining,
                )

        return skill_memories, general_memories

    def increment_hit_count(self, ids: list[int]) -> None:
        if not ids:
            return
        now = datetime.now(timezone.utc).isoformat()
        placeholders = ",".join("?" for _ in ids)
        with self._lock:
            self._conn.execute(
                f"UPDATE memories SET hit_count = hit_count + 1, last_hit_at = ?"
                f" WHERE id IN ({placeholders})",
                [now, *ids],
            )
            self._conn.commit()

    def count(self) -> int:
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) FROM memories").fetchone()
        return int(row[0]) if row else 0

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
        with self._lock:
            if user_id is not None:
                user_clause = "user_id = ?"
                user_params: tuple[object, ...] = (user_id,)
            else:
                user_clause = "user_id IS NULL"
                user_params = ()

            if skill_name is not None:
                skill_clause = "skill_name = ?"
                skill_params: tuple[object, ...] = (skill_name,)
            else:
                skill_clause = "skill_name IS NULL"
                skill_params = ()

            rows = self._conn.execute(
                "SELECT id, type, content, source_session, user_id, skill_name,"
                " created_at, hit_count, last_hit_at, updated_at, disabled"
                f" FROM memories WHERE {user_clause} AND {skill_clause}"
                " AND type = ? AND disabled = 0"
                " ORDER BY created_at DESC LIMIT ?",
                (*user_params, *skill_params, type, limit),
            ).fetchall()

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
        with self._lock:
            cursor = self._conn.execute(
                "UPDATE memories SET content = ?, updated_at = ? WHERE id = ?",
                (content, now, id),
            )
            self._conn.commit()
            return cursor.rowcount > 0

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
        if include_all_users:
            user_clause = "1 = 1"
            params: tuple[object, ...] = (id,)
        elif user_id is not None:
            user_clause = "user_id = ?"
            params: tuple[object, ...] = (id, user_id)
        else:
            user_clause = "user_id IS NULL"
            params = (id,)
        with self._lock:
            cursor = self._conn.execute(
                "UPDATE memories SET disabled = 1, superseded_by = ?, updated_at = ?"
                f" WHERE id = ? AND {user_clause}",
                (superseded_by, now, *params),
            )
            self._conn.commit()
            return cursor.rowcount > 0

    # ------------------------------------------------------------------
    # CRUD for user-facing management
    # ------------------------------------------------------------------

    _ALL_COLUMNS = (
        "id, type, content, source_session, user_id, skill_name,"
        " created_at, hit_count, last_hit_at, updated_at, disabled,"
        " record_type, scope, owner, topic, mem0_id, superseded_by, write_reason"
    )

    def _row_to_dict(self, row: tuple[Any, ...]) -> dict[str, Any]:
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

    def get(self, id: int, *, user_id: str | None) -> dict[str, Any] | None:
        """Get a single memory by id, scoped to user_id."""
        if user_id is None:
            user_clause = "user_id IS NULL"
            params: tuple[object, ...] = (id,)
        else:
            user_clause = "user_id = ?"
            params = (id, user_id)
        with self._lock:
            row = self._conn.execute(
                f"SELECT {self._ALL_COLUMNS} FROM memories"
                f" WHERE id = ? AND {user_clause}",
                params,
            ).fetchone()
        return self._row_to_dict(row) if row else None

    def get_by_scope_owner(self, id: int, *, scope: str, owner: str) -> dict[str, Any] | None:
        """Get a memory by id only when it belongs to the expected shared bucket."""
        with self._lock:
            row = self._conn.execute(
                f"SELECT {self._ALL_COLUMNS} FROM memories"
                " WHERE id = ? AND record_type = 'memory' AND scope = ? AND owner = ?",
                (id, scope, owner),
            ).fetchone()
        return self._row_to_dict(row) if row else None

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
        sets: list[str] = []
        vals: list[object] = []
        if content is not None:
            sets.append("content = ?")
            vals.append(content)
        if type is not None:
            sets.append("type = ?")
            vals.append(type)
        if not isinstance(skill_name, _Sentinel):
            sets.append("skill_name = ?")
            vals.append(skill_name)
        if disabled is not None:
            sets.append("disabled = ?")
            vals.append(disabled)
        for field, value in (
            ("record_type", record_type),
            ("scope", scope),
            ("owner", owner),
            ("topic", topic),
            ("write_reason", write_reason),
        ):
            if value is not None:
                sets.append(f"{field} = ?")
                vals.append(value)
        if not isinstance(mem0_id, _Sentinel):
            sets.append("mem0_id = ?")
            vals.append(mem0_id)
        if not sets:
            return False
        sets.append("updated_at = ?")
        vals.append(datetime.now(timezone.utc).isoformat())
        vals.append(id)
        if user_id is None:
            user_clause = "user_id IS NULL"
        else:
            user_clause = "user_id = ?"
            vals.append(user_id)
        with self._lock:
            cursor = self._conn.execute(
                f"UPDATE memories SET {', '.join(sets)}"
                f" WHERE id = ? AND {user_clause}",
                vals,
            )
            self._conn.commit()
            return cursor.rowcount > 0

    def delete(self, id: int, *, user_id: str) -> bool:
        """Delete a single memory, scoped to user_id."""
        with self._lock:
            cursor = self._conn.execute(
                "DELETE FROM memories WHERE id = ? AND user_id = ?",
                (id, user_id),
            )
            self._conn.commit()
            return cursor.rowcount > 0

    def batch_delete(self, ids: list[int], *, user_id: str) -> int:
        """Delete multiple memories, scoped to user_id. Returns deleted count."""
        if not ids:
            return 0
        placeholders = ",".join("?" for _ in ids)
        with self._lock:
            cursor = self._conn.execute(
                f"DELETE FROM memories WHERE id IN ({placeholders}) AND user_id = ?",
                [*ids, user_id],
            )
            self._conn.commit()
            return cursor.rowcount

    def batch_update_disabled(
        self, ids: list[int], *, user_id: str, disabled: int,
    ) -> int:
        """Enable or disable multiple memories. Returns updated count."""
        if not ids:
            return 0
        now = datetime.now(timezone.utc).isoformat()
        placeholders = ",".join("?" for _ in ids)
        with self._lock:
            cursor = self._conn.execute(
                f"UPDATE memories SET disabled = ?, updated_at = ?"
                f" WHERE id IN ({placeholders}) AND user_id = ?",
                [disabled, now, *ids, user_id],
            )
            self._conn.commit()
            return cursor.rowcount

    def list_page(
        self,
        user_id: str | None,
        *,
        include_all_users: bool = False,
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
            status: 'active' (disabled=0), 'disabled' (disabled=1), or None (all).
        """
        clauses: list[str] = []
        params: list[object] = []
        if not include_all_users:
            if user_id is None:
                clauses.append("user_id IS NULL")
            else:
                clauses.append("user_id = ?")
                params.append(user_id)

        if not isinstance(skill_name, _Sentinel):
            if skill_name is None:
                clauses.append("skill_name IS NULL")
            else:
                clauses.append("skill_name = ?")
                params.append(skill_name)
        if type is not None:
            clauses.append("type = ?")
            params.append(type)
        if record_type is not None:
            clauses.append("record_type = ?")
            params.append(record_type)
        if scope is not None:
            clauses.append("scope = ?")
            params.append(scope)
        if owner is not None:
            clauses.append("owner = ?")
            params.append(owner)
        if topic is not None:
            clauses.append("topic = ?")
            params.append(topic)
        if keyword:
            clauses.append("content LIKE ? ESCAPE '\\'")
            params.append(f"%{_escape_like(keyword)}%")
        if status == "active":
            clauses.append("disabled = 0")
        elif status == "disabled":
            clauses.append("disabled = 1")

        where = " AND ".join(clauses) if clauses else "1 = 1"

        with self._lock:
            total_row = self._conn.execute(
                f"SELECT COUNT(*) FROM memories WHERE {where}", params,
            ).fetchone()
            total = int(total_row[0]) if total_row else 0

            rows = self._conn.execute(
                f"SELECT {self._ALL_COLUMNS} FROM memories WHERE {where}"
                " ORDER BY created_at DESC LIMIT ? OFFSET ?",
                [*params, limit, offset],
            ).fetchall()

        return [self._row_to_dict(r) for r in rows], total

    def list_active_memory_candidates(
        self,
        *,
        user_id: str | None,
        scope: str,
        owner: str,
        limit: int,
    ) -> list[dict[str, Any]]:
        clauses = [
            "record_type = 'memory'",
            "scope = ?",
            "owner = ?",
            "disabled = 0",
        ]
        params: list[object] = [scope, owner]
        if scope == "user":
            if user_id is None:
                clauses.append("user_id IS NULL")
            else:
                clauses.append("user_id = ?")
                params.append(user_id)
        with self._lock:
            rows = self._conn.execute(
                f"SELECT {self._ALL_COLUMNS} FROM memories WHERE {' AND '.join(clauses)}"
                " ORDER BY created_at DESC LIMIT ?",
                [*params, limit],
            ).fetchall()
        return [self._row_to_dict(r) for r in rows]

    _EVICTION_LIMIT = 100

    def evict(self, user_id: str | None) -> int:
        with self._lock:
            return self._evict_locked(user_id)

    def _evict_locked(self, user_id: str | None) -> int:
        """Evict low-scoring active memories exceeding the per-bucket limit.

        Only ``disabled = 0`` memories participate in eviction. Disabled
        memories are preserved unconditionally.

        Returns the number of deleted rows.
        """
        if user_id is not None:
            user_clause = "user_id = ?"
            user_params: tuple[object, ...] = (user_id,)
        else:
            user_clause = "user_id IS NULL"
            user_params = ()

        count_row = self._conn.execute(
            f"SELECT COUNT(*) FROM memories WHERE {user_clause} AND disabled = 0",
            user_params,
        ).fetchone()
        total = int(count_row[0]) if count_row else 0

        if total <= self._EVICTION_LIMIT:
            return 0

        keep_rows = self._conn.execute(
            f"SELECT id FROM memories WHERE {user_clause} AND disabled = 0"
            f" ORDER BY ({self._SCORE_SQL}) DESC LIMIT ?",
            (*user_params, self._EVICTION_LIMIT),
        ).fetchall()
        keep_ids = {row[0] for row in keep_rows}

        keep_placeholders = ",".join("?" for _ in keep_ids)
        cursor = self._conn.execute(
            f"DELETE FROM memories WHERE {user_clause} AND disabled = 0"
            f" AND id NOT IN ({keep_placeholders})",
            (*user_params, *keep_ids),
        )
        self._conn.commit()
        deleted = cursor.rowcount
        if deleted:
            logger.info(
                "[Memory:淘汰] user=%s 淘汰 %d 条（保留 %d）",
                user_id, deleted, self._EVICTION_LIMIT,
            )
        return deleted


def should_extract(
    all_messages: list[dict[str, Any]],
    interaction_messages: list[dict[str, Any]] | None = None,
) -> bool:
    """Decide whether to trigger memory extraction.

    ``all_messages`` is the full session history — used only for the
    minimum-length gate (>= 4 messages).  Signal detection (corrections,
    tool errors) runs on ``interaction_messages`` only so that a single
    earlier correction does not cause extraction on every subsequent turn.
    """
    if len(all_messages) < 4:
        return False
    scan = interaction_messages if interaction_messages is not None else all_messages
    for message in scan:
        role = message.get("role", "")
        content = message.get("content", "")
        if not isinstance(content, str):
            continue
        if role == "tool" and "error" in content.lower():
            return True
        if role == "user" and (
            _CORRECTION_KEYWORDS.search(content)
            or _MEMORY_REQUEST_KEYWORDS.search(content)
        ):
            return True
    return False


def detect_skill_from_messages(messages: list[dict[str, Any]]) -> str | None:
    tool_keys: dict[str, list[str]] = {
        "Agent": ["skill_id"],
        "GetSkillContent": ["skill_name", "skill_id"],
    }
    skill_ids: set[str] = set()
    for message in messages:
        if message.get("role") != "assistant":
            continue
        for tool_call in message.get("tool_calls", []):
            function = tool_call.get("function", {})
            keys = tool_keys.get(function.get("name", ""))
            if not keys:
                continue
            try:
                arguments = json.loads(function.get("arguments", "{}"))
            except (json.JSONDecodeError, TypeError):
                continue
            skill_id = ""
            for key in keys:
                skill_id = arguments.get(key, "")
                if skill_id:
                    break
            if skill_id:
                skill_ids.add(skill_id)
    if len(skill_ids) == 1:
        return skill_ids.pop()
    if len(skill_ids) > 1:
        return _MULTI_SKILL
    return None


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
        build_trace_headers(trace_session_id, chat_run_id, "meta:memory")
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
        build_trace_headers(trace_session_id, chat_run_id, "meta:memory-dedupe")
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
