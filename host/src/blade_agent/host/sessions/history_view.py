"""Visible history entries for session statistics."""

from __future__ import annotations

from typing import Any, cast

from blade_agent.core.protocols.history import HistoryStore


def visible_history_entries(
    store: HistoryStore,
    branch_tip: str | None,
) -> list[dict[str, Any]]:
    primary_entries = store.entries(branch_tip=branch_tip)
    child_loop_names = {
        str(entry.get("loop_name") or "root")
        for entry in primary_entries
        if str(entry.get("loop_name") or "root") != "root"
    }
    all_entries = getattr(store, "all_entries", None)
    if not child_loop_names or not callable(all_entries):
        return primary_entries

    primary_ids = {
        str(entry.get("id") or "") for entry in primary_entries if entry.get("id")
    }
    included_ids = set(primary_ids)
    merged: list[dict[str, Any]] = []
    for entry in cast(list[dict[str, Any]], all_entries()):
        entry_id = str(entry.get("id") or "")
        parent_id = str(entry.get("parent_id") or "")
        loop_name = str(entry.get("loop_name") or "root")
        is_primary_entry = entry_id in primary_ids
        is_child_loop_continuation = (
            loop_name in child_loop_names and parent_id in included_ids
        )
        if not is_primary_entry and not is_child_loop_continuation:
            continue
        merged.append(entry)
        if entry_id:
            included_ids.add(entry_id)
    return merged
