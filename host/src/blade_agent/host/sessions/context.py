"""History-derived helpers for prompt/context construction."""

from __future__ import annotations

from typing import Any

from blade_agent.core.protocols.history import HistoryStore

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
            if entry.get("kind") != "planning_enter":
                continue
            enter_id = entry.get("id")
            found_exit = False
            for candidate in entries[index + 1 :]:
                kind = candidate.get("kind")
                if kind == "planning_exit":
                    found_exit = True
                elif kind == "planning_summary" and found_exit and isinstance(enter_id, str):
                    compressed_enter_ids.add(enter_id)
                    break

        result: list[dict[str, Any]] = []
        in_compressed = False
        for entry in entries:
            kind = entry.get("kind")
            if kind == "planning_enter":
                if entry.get("id") in compressed_enter_ids:
                    in_compressed = True
                continue
            if kind == "planning_exit":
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
