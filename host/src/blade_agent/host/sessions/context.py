"""History-derived helpers for prompt/context construction."""

from __future__ import annotations

from typing import Any

from blade_agent.core.protocols.history import HistoryStore

from .mode_helpers import is_planning_enter, is_planning_exit

LLM_CONTEXT_KINDS = frozenset({"message", "planning_summary", "compaction"})


class ContextBuilder:
    """Build host-level derived context from a pure history store."""

    def __init__(self, store: HistoryStore) -> None:
        self._store = store

    def build_llm_context(
        self,
        *,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]:
        entries = self._store.entries(branch_tip=branch_tip)
        if not entries:
            return []

        compressed_enter_ids: set[str] = set()
        for index, entry in enumerate(entries):
            if not is_planning_enter(entry):
                continue
            enter_id = entry.get("id")
            if not isinstance(enter_id, str):
                continue
            slice_end = next(
                (
                    offset
                    for offset, candidate in enumerate(entries[index + 1 :], start=index + 1)
                    if is_planning_enter(candidate)
                ),
                len(entries),
            )
            segment = entries[index + 1 : slice_end]
            has_exit = any(is_planning_exit(candidate) for candidate in segment)
            has_summary = any(
                candidate.get("kind") == "planning_summary"
                for candidate in segment
            )
            if has_exit and has_summary:
                compressed_enter_ids.add(enter_id)

        result: list[dict[str, Any]] = []
        in_compressed = False
        for entry in entries:
            kind = entry.get("kind")
            if is_planning_enter(entry):
                if entry.get("id") in compressed_enter_ids:
                    in_compressed = True
                continue
            if is_planning_exit(entry):
                in_compressed = False
                continue
            if in_compressed and kind == "message":
                continue
            if kind in LLM_CONTEXT_KINDS:
                message = entry.get("message")
                if isinstance(message, dict):
                    result.append(dict(message))
        return result

    def has_marker(self, marker: str, *, branch_tip: str | None = None) -> bool:
        return self.scan_markers([marker], branch_tip=branch_tip).get(marker, False)

    def scan_markers(
        self,
        markers: list[str],
        *,
        branch_tip: str | None = None,
    ) -> dict[str, bool]:
        found = {marker: False for marker in markers}
        if not markers:
            return found
        for entry in self._store.entries(branch_tip=branch_tip):
            message = entry.get("message")
            if not isinstance(message, dict):
                continue
            text = self._extract_text(message.get("content", ""))
            if not text:
                continue
            for marker in markers:
                if not found[marker] and marker in text:
                    found[marker] = True
        return found

    @staticmethod
    def _extract_text(content: Any) -> str:
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            return "".join(
                str(part.get("text", ""))
                for part in content
                if isinstance(part, dict) and part.get("type") == "text"
            )
        return str(content)
