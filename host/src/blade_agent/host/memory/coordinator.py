"""Memory injection coordinator — centralizes memory retrieval and formatting."""

from __future__ import annotations

import json
import logging
from typing import Any, TypedDict

from .relevance import should_keep_memory_candidate
from .service import MemoryService
from .store import MemoryStore, format_for_injection

logger = logging.getLogger(__name__)

_DEFAULT_INJECTION_LIMIT = 20


class InjectionResult(TypedDict):
    injected: list[dict[str, Any]]
    skill_memories: list[dict[str, Any]]
    general_memories: list[dict[str, Any]]
    text: str


class MemoryInjectionCoordinator:
    """Coordinate memory retrieval and injection for chat, skill, and fork paths."""

    def __init__(self, store: MemoryStore, service: MemoryService | None = None) -> None:
        self._store = store
        self._service = service

    def inject(
        self,
        *,
        user_id: str | None,
        skill_name: str | None = None,
        limit: int = _DEFAULT_INJECTION_LIMIT,
        update_hit_count: bool = True,
        include_general: bool = True,
    ) -> InjectionResult:
        """Retrieve and format memories for injection.

        When skill_name is provided, queries skill-scoped memories first, then
        fills remaining budget with general memories. Skill memories always
        appear before general memories in the output.

        Args:
            update_hit_count: If True (default), increment hit_count on all
                injected memories. Set to False when the caller needs to
                inspect results before deciding whether to commit the hit
                (e.g. canonical-name fallback in GetSkillContent).
        """
        # list_for_injection handles two separate queries (skill vs general),
        # composite scoring, disabled filtering, and budget allocation.
        skill_memories, general_memories = self._store.list_for_injection(
            user_id=user_id, skill_name=skill_name, limit=limit,
        )

        if not include_general:
            general_memories = []

        injected = skill_memories + general_memories

        # Format text
        text = format_for_injection(injected) if injected else ""

        # Update hit counts
        if injected and update_hit_count:
            self._store.increment_hit_count([int(m["id"]) for m in injected])
            logger.info(
                "[Memory:注入] user=%s skill=%s 注入 %d 条（技能 %d + 通用 %d）",
                user_id, skill_name, len(injected),
                len(skill_memories), len(general_memories),
            )

        return InjectionResult(
            injected=injected,
            skill_memories=skill_memories,
            general_memories=general_memories,
            text=text,
        )

    def inject_for_chat(
        self,
        *,
        user_id: str | None,
        query: str,
        biz_role_owner: str | None = None,
        per_scope_limit: int = 6,
        min_similarity: float = 0.18,
        update_hit_count: bool = True,
    ) -> InjectionResult:
        """Retrieve user and BizRole memory with the current user message.

        Skill Comments are intentionally excluded here. They are attached by
        the skill content path because they behave like comments on a skill,
        not like globally retrievable memory.
        """
        injected: list[dict[str, Any]] = []
        if self._service is not None and query.strip():
            injected.extend(
                self._semantic_scope_rows(
                    query=query,
                    user_id=user_id,
                    scope="user",
                    owner=user_id or "",
                    limit=per_scope_limit,
                    min_similarity=min_similarity,
                )
            )
            if biz_role_owner:
                injected.extend(
                    self._semantic_scope_rows(
                        query=query,
                        user_id=user_id,
                        scope="biz_role",
                        owner=biz_role_owner,
                        limit=per_scope_limit,
                        min_similarity=min_similarity,
                    )
                )
        else:
            _, general_memories = self._store.list_for_injection(
                user_id=user_id,
                skill_name=None,
                limit=per_scope_limit,
            )
            injected = [
                item
                for item in general_memories
                if item.get("record_type") == "memory"
                and item.get("scope") in (None, "user")
            ]

        injected = _dedupe_rows(injected)
        text = format_for_injection(injected) if injected else ""
        if injected and update_hit_count:
            self._store.increment_hit_count([int(m["id"]) for m in injected])
            logger.info("[Memory:语义注入] user=%s 注入 %d 条", user_id, len(injected))
        return InjectionResult(
            injected=injected,
            skill_memories=[],
            general_memories=injected,
            text=text,
        )

    def _semantic_scope_rows(
        self,
        *,
        query: str,
        user_id: str | None,
        scope: str,
        owner: str,
        limit: int,
        min_similarity: float,
    ) -> list[dict[str, Any]]:
        if self._service is None or (not owner and scope != "user"):
            return []
        results = self._service.search_memory(
            query=query,
            user_id=user_id,
            scope=scope,
            owner=owner,
            limit=limit,
        )
        result_ids = [
            str(item.get("memory_id") or item.get("id") or "")
            for item in results
            if should_keep_memory_candidate(
                item.get("normalized_score"),
                kind="similarity",
                min_similarity=min_similarity,
            )
        ]
        if not result_ids:
            return []
        rows, _ = self._store.list_page(
            user_id,
            include_all_users=scope == "biz_role",
            record_type="memory",
            scope=scope,
            owner=owner,
            status="active",
            limit=100,
        )
        rows_by_mem0 = {
            str(row.get("mem0_id")): row
            for row in rows
            if row.get("mem0_id")
        }
        rows_by_id = {str(row["id"]): row for row in rows}
        return [
            rows_by_id[result_id] if result_id in rows_by_id else rows_by_mem0[result_id]
            for result_id in result_ids
            if result_id in rows_by_id or result_id in rows_by_mem0
        ]

    def commit_hit_count(self, result: InjectionResult) -> None:
        """Manually commit hit_count for an InjectionResult.

        Use after inject(update_hit_count=False) when the caller has confirmed
        the result will be used.
        """
        if result["injected"]:
            self._store.increment_hit_count(
                [int(m["id"]) for m in result["injected"]]
            )


def _dedupe_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    seen: set[int] = set()
    unique: list[dict[str, Any]] = []
    for row in rows:
        try:
            row_id = int(row["id"])
        except (KeyError, TypeError, ValueError):
            continue
        if row_id in seen:
            continue
        seen.add(row_id)
        unique.append(row)
    return unique


# ---------------------------------------------------------------------------
# Skill detection for injection (aggressive — returns latest skill)
# ---------------------------------------------------------------------------

# Reuse the same tool-name → argument-key mapping from store.py
_SKILL_TOOL_KEYS: dict[str, list[str]] = {
    "Agent": ["skill_id"],
    "GetSkillContent": ["skill_name", "skill_id"],
    "RunSkillTool": ["skill_id"],
}


def _llm_tool_base_name(name: str) -> str:
    """去掉 ToolRegistry 暴露给模型时的命名空间前缀（如 ``skill:GetSkillContent``）。"""
    n = str(name or "").strip()
    if ":" in n:
        return n.split(":", 1)[-1].strip()
    return n


def detect_latest_skill_for_injection(
    messages: list[dict[str, Any]],
) -> str | None:
    """Return the last explicitly invoked skill, for injection use only.

    Unlike ``detect_skill_from_messages`` (conservative, used for extraction),
    this function always returns the *most recent* skill even when multiple
    skills appear in the conversation. This allows the injection path to
    prefer the current working context.

    Returns:
        The skill name string of the most recently invoked skill, or None.
    """
    latest: str | None = None
    for msg in messages:
        if msg.get("role") != "assistant":
            continue
        for tc in msg.get("tool_calls", []):
            fn = tc.get("function", {})
            keys = _SKILL_TOOL_KEYS.get(_llm_tool_base_name(str(fn.get("name", ""))))
            if not keys:
                continue
            try:
                args = json.loads(fn.get("arguments", "{}"))
            except (json.JSONDecodeError, TypeError):
                continue
            for k in keys:
                sid = args.get(k, "")
                if sid:
                    latest = sid
                    break
    return latest
