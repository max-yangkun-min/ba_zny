"""Lexical memory retrieval fallback."""

from __future__ import annotations

import math
import re
import logging
from collections import Counter
from typing import Any

import jieba

from .service import MemoryService
from .store import _UNSET, MemoryStore


_ASCII_RE = re.compile(r"[A-Za-z0-9_]+")
_CONDITIONAL_NEGATIVE_RE = re.compile(
    r"^(?P<condition>(?:当|如果|若|遇到).{2,80}?)(?:时|，|,).{0,12}?"
    r"(?:不要|避免|别|不能|不应|不要再)"
)
jieba.setLogLevel(logging.WARNING)
_STOP_TOKENS = {
    " ",
    "，",
    "。",
    "？",
    "?",
    "的",
    "了",
    "和",
    "与",
    "或",
    "在",
    "给",
    "我",
    "你",
    "他",
    "她",
    "它",
    "要",
    "先",
    "再",
    "写",
    "说",
    "做",
    "用",
    "按",
    "时",
    "是",
    "应该",
    "怎么",
    "什么",
    "如何",
    "帮",
    "一下",
    "请",
    "简短",
    "回答",
    "直接",
    "即可",
    "建议",
    "偏好",
    "顺序",
    "组织",
    "结构",
    "格式",
    "记录",
    "使用",
    "发现",
    "一条",
    "比较",
    "好",
    "当问",
    "skill",
}


def tokenize_memory_text(text: str) -> list[str]:
    tokens = [
        token.strip().lower()
        for token in jieba.cut(text)
        if token.strip() and token.strip().lower() not in _STOP_TOKENS
    ]
    seen = set(tokens)
    ascii_tokens = []
    for match in _ASCII_RE.finditer(text):
        token = match.group(0).lower()
        if token in _STOP_TOKENS or token in seen:
            continue
        seen.add(token)
        ascii_tokens.append(token)
    return tokens + ascii_tokens


def _tokenize_document_text(text: str) -> list[str]:
    """Tokenize stored memory text for retrieval.

    Conditional negative memories often mention both the trigger and the topic
    that should not be applied, e.g. "when asking breakfast, do not apply PRD
    preference". For retrieval, indexing the whole sentence makes the blocked
    topic look relevant. Index the condition side so the memory is recalled by
    the trigger instead.
    """
    match = _CONDITIONAL_NEGATIVE_RE.search(text.strip())
    if match:
        return tokenize_memory_text(match.group("condition"))
    return tokenize_memory_text(text)


class LexicalMemoryService(MemoryService):
    """Coordinates blade-agent memory rows with BM25-like lexical retrieval."""

    def __init__(self, *, store: MemoryStore, min_score: float = 0.3) -> None:
        self._store = store
        self._min_score = min_score

    def index_memory(
        self,
        *,
        content: str,
        source_session: str,
        user_id: str | None,
        scope: str,
        owner: str,
        topic: str | None,
        type: str,
    ) -> str | None:
        """Canonical SQL rows are already searchable; no external index exists."""
        return None

    def delete_memory_index(self, index_id: str) -> None:
        """Lexical retrieval has no external index to clean up."""

    def add_memory(
        self,
        *,
        type: str,
        content: str,
        source_session: str,
        user_id: str | None,
        scope: str,
        owner: str,
        topic: str | None = None,
        write_reason: str | None = None,
    ) -> int:
        return self._store.add(
            type=type,
            content=content,
            source_session=source_session,
            user_id=user_id,
            record_type="memory",
            scope=scope,
            owner=owner,
            topic=topic,
            write_reason=write_reason,
        )

    def add_skill_comment(
        self,
        *,
        type: str,
        content: str,
        source_session: str,
        user_id: str | None,
        skill_name: str,
        topic: str | None = None,
        write_reason: str | None = None,
    ) -> int:
        return self._store.add(
            type=type,
            content=content,
            source_session=source_session,
            user_id=user_id,
            skill_name=skill_name,
            record_type="skill_comment",
            scope="skill_comment",
            owner=skill_name,
            topic=topic,
            write_reason=write_reason,
        )

    def replace_memory(
        self,
        *,
        target_memory_id: int,
        type: str,
        content: str,
        source_session: str,
        user_id: str | None,
        scope: str,
        owner: str,
        topic: str | None,
        write_reason: str | None = None,
    ) -> int:
        old_row = self._store.get(target_memory_id, user_id=user_id)
        replace_shared_row = False
        if old_row is None and scope == "biz_role":
            old_row = self._store.get_by_scope_owner(
                target_memory_id,
                scope=scope,
                owner=owner,
            )
            replace_shared_row = old_row is not None
        new_id = self.add_memory(
            type=type,
            content=content,
            source_session=source_session,
            user_id=user_id,
            scope=scope,
            owner=owner,
            topic=topic,
            write_reason=write_reason,
        )
        self._store.supersede(
            target_memory_id,
            superseded_by=new_id,
            user_id=user_id,
            include_all_users=replace_shared_row,
        )
        return new_id

    def update_memory(
        self,
        *,
        memory_id: int,
        user_id: str | None,
        content: str | None = None,
        type: str | None = None,
        skill_name: Any = _UNSET,
        disabled: int | None = None,
        record_type: str | None = None,
        scope: str | None = None,
        owner: str | None = None,
        topic: str | None = None,
        write_reason: str | None = None,
    ) -> bool:
        return self._store.update(
            memory_id,
            user_id=user_id,
            content=content,
            type=type,
            skill_name=skill_name,
            disabled=disabled,
            record_type=record_type,
            scope=scope,
            owner=owner,
            topic=topic,
            write_reason=write_reason,
        )

    def delete_memory(self, *, memory_id: int, user_id: str) -> bool:
        return self._store.delete(memory_id, user_id=user_id)

    def search_memory(
        self,
        *,
        query: str,
        user_id: str | None,
        scope: str,
        owner: str,
        limit: int = 8,
    ) -> list[dict[str, Any]]:
        rows = self._store.list_active_memory_candidates(
            user_id=user_id,
            scope=scope,
            owner=owner,
            limit=max(limit * 8, 40),
        )
        if not rows:
            return []
        query_tokens = tokenize_memory_text(query)
        if not query_tokens:
            return []
        scored = _bm25_score(query_tokens, rows)
        results: list[dict[str, Any]] = []
        query_token_set = set(query_tokens)
        for row, score in scored:
            if score < self._min_score:
                continue
            if not _has_enough_token_overlap(query_token_set, row):
                continue
            results.append(
                {
                    "id": f"lexical-{row['id']}",
                    "memory_id": row["id"],
                    "memory": row["content"],
                    "content": row["content"],
                    "topic": row.get("topic"),
                    "score": score,
                    "normalized_score": min(1.0, 1.0 - math.exp(-score)),
                    "raw_score": score,
                }
            )
            if len(results) >= limit:
                break
        return results


def _bm25_score(
    query_tokens: list[str],
    rows: list[dict[str, Any]],
) -> list[tuple[dict[str, Any], float]]:
    documents = [_tokenize_document_text(str(row.get("content") or "")) for row in rows]
    doc_count = len(documents)
    avg_len = sum(len(doc) for doc in documents) / max(doc_count, 1)
    doc_freq: Counter[str] = Counter()
    for doc in documents:
        doc_freq.update(set(doc))

    k1 = 1.5
    b = 0.75
    ranked: list[tuple[dict[str, Any], float]] = []
    for row, doc in zip(rows, documents, strict=True):
        if not doc:
            continue
        counts = Counter(doc)
        score = 0.0
        for token in query_tokens:
            tf = counts[token]
            if tf == 0:
                continue
            idf = math.log(1 + (doc_count - doc_freq[token] + 0.5) / (doc_freq[token] + 0.5))
            denom = tf + k1 * (1 - b + b * len(doc) / max(avg_len, 1))
            score += idf * (tf * (k1 + 1) / denom)
            if token.isascii() and len(token) >= 2:
                score += idf
        ranked.append((row, score))
    ranked.sort(key=lambda item: item[1], reverse=True)
    return ranked


def _has_enough_token_overlap(query_tokens: set[str], row: dict[str, Any]) -> bool:
    document_tokens = set(_tokenize_document_text(str(row.get("content") or "")))
    overlap = query_tokens & document_tokens
    if len(overlap) != 1:
        return bool(overlap)
    topic_tokens = set(tokenize_memory_text(str(row.get("topic") or "")))
    return next(iter(overlap)) in topic_tokens
