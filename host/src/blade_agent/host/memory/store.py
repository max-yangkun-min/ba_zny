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

_CORRECTION_KEYWORDS = re.compile(
    r"不对|错了|不是这样|应该是|改成|不要|换一种|别用|搞错|重新来|不行"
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
        try:
            self._conn.execute("ALTER TABLE memories ADD COLUMN skill_name TEXT")
        except sqlite3.OperationalError:
            pass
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
            cursor = self._conn.execute(
                "INSERT INTO memories (type, content, source_session, user_id, skill_name, created_at)"
                " VALUES (?, ?, ?, ?, ?, ?)",
                (type, content, source_session, user_id, skill_name, now),
            )
            self._conn.commit()
            return int(cursor.lastrowid)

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
        return int(row[0]) if row else 0


def should_extract(messages: list[dict[str, Any]]) -> bool:
    if len(messages) < 4:
        return False
    for message in messages:
        role = message.get("role", "")
        content = message.get("content", "")
        if not isinstance(content, str):
            continue
        if role == "tool" and "error" in content.lower():
            return True
        if role == "user" and _CORRECTION_KEYWORDS.search(content):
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
    config = LLMRequestConfig(model=profile.model, enable_thinking=False)
    trace_session_id, chat_run_id, _ = extract_trace_context(trace_context)
    if trace_session_id and chat_run_id:
        config = config.with_extra_headers(
            build_trace_headers(trace_session_id, chat_run_id, "meta:memory")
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
    raw = raw.strip()
    if raw.startswith("```"):
        lines = [line for line in raw.split("\n") if not line.strip().startswith("```")]
        raw = "\n".join(lines).strip()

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
