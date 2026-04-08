"""Memory injection coordinator — centralizes memory retrieval and formatting."""

from __future__ import annotations

import json
import logging
from typing import Any, TypedDict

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

    def __init__(self, store: MemoryStore) -> None:
        self._store = store

    def inject(
        self,
        *,
        user_id: str | None,
        skill_name: str | None = None,
        limit: int = _DEFAULT_INJECTION_LIMIT,
        update_hit_count: bool = True,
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
        skill_memories: list[dict[str, Any]] = []
        general_memories: list[dict[str, Any]] = []

        if skill_name:
            # Query skill memories and general memories as two separate queries
            # to avoid general memories crowding out skill memories via LIMIT.
            skill_memories = self._store.list_recent(
                user_id=user_id, skill_name=skill_name, limit=limit,
                skill_only=True,
            )
            remaining = limit - len(skill_memories)
            if remaining > 0:
                general_memories = self._store.list_recent(
                    user_id=user_id, skill_name=None, limit=remaining,
                )
        else:
            # General only
            general_memories = self._store.list_recent(
                user_id=user_id, skill_name=None, limit=limit,
            )

        # Merge: skill first, then general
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

    def commit_hit_count(self, result: InjectionResult) -> None:
        """Manually commit hit_count for an InjectionResult.

        Use after inject(update_hit_count=False) when the caller has confirmed
        the result will be used.
        """
        if result["injected"]:
            self._store.increment_hit_count(
                [int(m["id"]) for m in result["injected"]]
            )


# ---------------------------------------------------------------------------
# Skill detection for injection (aggressive — returns latest skill)
# ---------------------------------------------------------------------------

# Reuse the same tool-name → argument-key mapping from store.py
_SKILL_TOOL_KEYS: dict[str, list[str]] = {
    "Agent": ["skill_id"],
    "GetSkillContent": ["skill_name", "skill_id"],
}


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
            keys = _SKILL_TOOL_KEYS.get(fn.get("name", ""))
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
