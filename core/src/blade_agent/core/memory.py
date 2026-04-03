"""Workspace-level learning memory: extract and inject experience from conversations."""

from __future__ import annotations

import json
import logging
import re
import sqlite3
import threading
from datetime import datetime, timezone
from typing import Any

from .config import LLMProfile
from .llm import chat_completion

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Heuristic keywords
# ---------------------------------------------------------------------------

_CORRECTION_KEYWORDS = re.compile(
    r"不对|错了|不是这样|应该是|改成|不要|换一种|别用|搞错|重新来|不行"
)

# ---------------------------------------------------------------------------
# Extraction prompt
# ---------------------------------------------------------------------------

_EXTRACTION_SYSTEM_PROMPT = """\
你是一个经验提取助手。分析对话记录，提取两类可复用的经验：

1. **feedback**（用户反馈）：用户纠正了 agent 的错误理解、指出了正确的业务流程、\
表达了偏好或约束（例如"不要用 XX 方式"、"应该先做 YY 再做 ZZ"）。

2. **experience**（试错经验）：agent 尝试了多种工具调用方式后找到了有效路径，\
或者发现某个工具/参数组合会报错而换了另一种方式成功。

返回一个 JSON 数组，每个元素包含 type 和 content 字段：
[{"type": "feedback", "content": "..."}, {"type": "experience", "content": "..."}]

规则：
- 只提取对未来会话有价值的通用经验，不要提取仅对本次任务有效的临时信息
- 如果对话中没有值得提取的经验，返回空数组 []
- 每条 content 控制在 50 词以内，用中文描述
- 最多提取 5 条"""


# ---------------------------------------------------------------------------
# MemoryStore
# ---------------------------------------------------------------------------


class MemoryStore:
    """SQLite-backed memory store, shares connection and lock with SessionIndex."""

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
        # Migrate existing tables: add skill_name column if missing
        try:
            self._conn.execute("ALTER TABLE memories ADD COLUMN skill_name TEXT")
        except sqlite3.OperationalError:
            pass  # Column already exists
        self._conn.commit()

    def add(
        self,
        type: str,
        content: str,
        source_session: str,
        user_id: str | None = None,
        skill_name: str | None = None,
    ) -> int:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO memories (type, content, source_session, user_id, skill_name, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (type, content, source_session, user_id, skill_name, now),
            )
            self._conn.commit()
            mid = cur.lastrowid
            logger.info(
                "[Memory:写入] id=%s type=%s skill=%s user=%s content=%s",
                mid, type, skill_name, user_id, content[:80],
            )
            return mid  # type: ignore[return-value]

    def list_recent(
        self,
        user_id: str | None = None,
        skill_name: str | None = None,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        with self._lock:
            # Build user filter
            if user_id:
                user_clause = "(user_id = ? OR user_id IS NULL)"
                user_params: tuple = (user_id,)
            else:
                user_clause = "user_id IS NULL"
                user_params = ()

            # Build skill filter
            if skill_name:
                # Skill-scoped: return memories for this skill + general (NULL)
                skill_clause = "(skill_name = ? OR skill_name IS NULL)"
                skill_params = (skill_name,)
            else:
                # No skill context: only general memories
                skill_clause = "skill_name IS NULL"
                skill_params = ()

            query = (
                "SELECT id, type, content, source_session, user_id, skill_name, created_at, hit_count "
                f"FROM memories WHERE {user_clause} AND {skill_clause} "
                "ORDER BY created_at DESC LIMIT ?"
            )
            rows = self._conn.execute(
                query, (*user_params, *skill_params, limit)
            ).fetchall()
        logger.info(
            "[Memory:查询] user=%s skill=%s → %d 条记忆",
            user_id, skill_name, len(rows),
        )
        return [
            {
                "id": r[0],
                "type": r[1],
                "content": r[2],
                "source_session": r[3],
                "user_id": r[4],
                "skill_name": r[5],
                "created_at": r[6],
                "hit_count": r[7],
            }
            for r in rows
        ]

    def increment_hit_count(self, ids: list[int]) -> None:
        if not ids:
            return
        placeholders = ",".join("?" for _ in ids)
        with self._lock:
            self._conn.execute(
                f"UPDATE memories SET hit_count = hit_count + 1 WHERE id IN ({placeholders})",
                ids,
            )
            self._conn.commit()

    def count(self) -> int:
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) FROM memories").fetchone()
            return row[0] if row else 0


# ---------------------------------------------------------------------------
# Heuristic pre-filter
# ---------------------------------------------------------------------------


def should_extract(messages: list[dict[str, Any]]) -> bool:
    """Check if the interaction contains signals worth extracting memories from."""
    if len(messages) < 4:
        return False

    for msg in messages:
        role = msg.get("role", "")
        content = msg.get("content", "")
        if not isinstance(content, str):
            continue

        # Trial-and-error signal: tool results with errors
        if role == "tool" and "error" in content.lower():
            return True

        # User correction signal
        if role == "user" and _CORRECTION_KEYWORDS.search(content):
            return True

    return False


_MULTI_SKILL = "__MULTI__"


def detect_skill_from_messages(messages: list[dict[str, Any]]) -> str | None:
    """Detect a single skill from tool calls in the conversation.

    Checks both Agent(skill_id=...) fork calls and GetSkillContent(skill_name=...)
    direct skill reads.

    Returns:
        - The skill name string if exactly one unique skill was invoked
        - _MULTI_SKILL sentinel if multiple different skills were invoked
        - None if no skills were invoked
    """
    # Map: tool_name -> list of argument keys to check (first non-empty wins)
    _SKILL_TOOL_KEYS: dict[str, list[str]] = {
        "Agent": ["skill_id"],
        "GetSkillContent": ["skill_name", "skill_id"],
    }

    skill_ids: set[str] = set()
    for msg in messages:
        if msg.get("role") != "assistant":
            continue
        for tc in msg.get("tool_calls", []):
            fn = tc.get("function", {})
            keys = _SKILL_TOOL_KEYS.get(fn.get("name", ""))
            if not keys:
                continue
            try:
                args = json.loads(fn.get("arguments", "{}"))
            except (json.JSONDecodeError, TypeError):
                continue
            sid = ""
            for k in keys:
                sid = args.get(k, "")
                if sid:
                    break
            if sid:
                skill_ids.add(sid)
    if len(skill_ids) == 1:
        return skill_ids.pop()
    if len(skill_ids) > 1:
        return _MULTI_SKILL
    return None


# ---------------------------------------------------------------------------
# Message serialization (for LLM extraction input)
# ---------------------------------------------------------------------------


def _serialize_messages(messages: list[dict[str, Any]]) -> str:
    """Serialize messages into readable text for the extraction LLM."""
    lines: list[str] = []
    for msg in messages:
        role = msg.get("role", "unknown")
        content = msg.get("content", "")
        if role == "user":
            lines.append(f"[用户]: {content}")
        elif role == "assistant":
            if content:
                lines.append(f"[助手]: {content}")
            for tc in msg.get("tool_calls", []):
                fn = tc.get("function", {})
                args = fn.get("arguments", "")
                if len(args) > 200:
                    args = args[:200] + "..."
                lines.append(f"[助手调用 {fn.get('name', '?')}({args})]")
        elif role == "tool":
            result = content if isinstance(content, str) else str(content)
            if len(result) > 500:
                result = result[:500] + "..."
            lines.append(f"[工具结果]: {result}")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Injection formatting
# ---------------------------------------------------------------------------


def _format_memory_item(m: dict[str, Any]) -> str:
    skill = m.get("skill_name")
    if skill:
        return f"- [{skill}] {m['content']}"
    return f"- {m['content']}"


def format_for_injection(memories: list[dict[str, Any]]) -> str:
    """Format memories as a <workspace-memory> block for system prompt injection."""
    feedback = [m for m in memories if m["type"] == "feedback"]
    experience = [m for m in memories if m["type"] == "experience"]

    sections: list[str] = []
    if feedback:
        items = "\n".join(_format_memory_item(m) for m in feedback)
        sections.append(f"## 用户反馈\n{items}")
    if experience:
        items = "\n".join(_format_memory_item(m) for m in experience)
        sections.append(f"## 试错经验\n{items}")

    if not sections:
        return ""

    body = "\n\n".join(sections)
    return (
        "<workspace-memory>\n"
        "以下是从过去会话中积累的经验，请在工作中参考：\n\n"
        f"{body}\n"
        "</workspace-memory>"
    )


# ---------------------------------------------------------------------------
# LLM-based extraction
# ---------------------------------------------------------------------------


async def extract_memories(
    profile: LLMProfile,
    messages: list[dict[str, Any]],
    *,
    session_id: str = "",
    session_path: str = "",
    session_name: str = "",
) -> list[dict[str, str]]:
    """Call LLM to extract memories from conversation messages.

    Returns list of {"type": "feedback"|"experience", "content": "..."}.
    """
    conversation_text = _serialize_messages(messages)
    if not conversation_text.strip():
        return []

    result = await chat_completion(
        profile,
        [
            {"role": "system", "content": _EXTRACTION_SYSTEM_PROMPT},
            {
                "role": "user",
                "content": (
                    f"<conversation>\n{conversation_text}\n</conversation>\n\n"
                    "请提取可复用的经验。"
                ),
            },
        ],
        session_id=session_id,
        session_path=f"{session_path}/memory-extraction",
        session_name=session_name,
    )

    raw = result.get("content", "")
    logger.info("[Memory:LLM输入] %s", conversation_text[:500])
    logger.info("[Memory:LLM输出] %s", raw[:500])
    return _parse_extraction_response(raw)


def _parse_extraction_response(raw: str) -> list[dict[str, str]]:
    """Parse the LLM extraction response into a list of memory dicts."""
    # Try to find JSON array in the response
    raw = raw.strip()
    # Strip markdown code fence if present
    if raw.startswith("```"):
        lines = raw.split("\n")
        lines = [line for line in lines if not line.strip().startswith("```")]
        raw = "\n".join(lines).strip()

    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        # Try to extract JSON array from surrounding text
        match = re.search(r"\[.*\]", raw, re.DOTALL)
        if match:
            try:
                data = json.loads(match.group())
            except json.JSONDecodeError:
                logger.warning("Failed to parse memory extraction response: %s", raw[:200])
                return []
        else:
            return []

    if not isinstance(data, list):
        return []

    valid = []
    for item in data:
        if (
            isinstance(item, dict)
            and item.get("type") in ("feedback", "experience")
            and isinstance(item.get("content"), str)
            and item["content"].strip()
        ):
            valid.append({"type": item["type"], "content": item["content"].strip()})
    return valid[:5]  # cap at 5
