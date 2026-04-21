"""Tests for HistoryStore.mark_deprecated + ContextBuilder prefix injection.

Covers R5.8 and R5.9: What-if rerun logically invalidates step[N..END] messages
without deleting them, and the LLM sees the content prefixed with "[已作废 ·
whatif 重跑] ".
"""

from __future__ import annotations

from pathlib import Path

from blade_agent.host.sessions.context import DEPRECATED_PREFIX, ContextBuilder
from blade_agent.host.sessions.history import JsonlHistoryStore


def _make_store(tmp_path: Path) -> JsonlHistoryStore:
    store = JsonlHistoryStore(tmp_path)
    store.create_header(session_id="s1")
    return store


def test_mark_deprecated_records_ids(tmp_path: Path) -> None:
    store = _make_store(tmp_path)
    eid1 = store.append({"kind": "message", "message": {"role": "user", "content": "old"}})
    eid2 = store.append(
        {"kind": "message", "message": {"role": "assistant", "content": "reply"}}
    )
    store.mark_deprecated([eid1], "whatif_rerun")

    assert store.deprecated_ids() == frozenset({eid1})
    assert eid2 not in store.deprecated_ids()


def test_mark_deprecated_is_append_only_and_persisted(tmp_path: Path) -> None:
    store = _make_store(tmp_path)
    eid = store.append({"kind": "message", "message": {"role": "user", "content": "x"}})
    store.mark_deprecated([eid], "whatif_rerun")

    # Reload simulates a fresh page load / server restart
    reloaded = JsonlHistoryStore(tmp_path)
    assert reloaded.deprecated_ids() == frozenset({eid})
    # Original entry still queryable (not physically removed)
    entries = reloaded.entries()
    assert any(e.get("id") == eid for e in entries)


def test_mark_deprecated_filters_unknown_and_duplicates(tmp_path: Path) -> None:
    store = _make_store(tmp_path)
    eid = store.append({"kind": "message", "message": {"role": "user", "content": "x"}})
    # Unknown id is silently dropped; re-marking same id is a no-op
    store.mark_deprecated([eid, "does-not-exist"], "whatif_rerun")
    store.mark_deprecated([eid], "whatif_rerun")

    # Count events in the jsonl — should be exactly 1 (the second call is a
    # full no-op because nothing new to add)
    raw = store.history_dir.joinpath("session.jsonl").read_text(encoding="utf-8")
    events = [line for line in raw.splitlines() if '"mark_deprecated"' in line]
    assert len(events) == 1


def test_context_builder_prefixes_deprecated_messages(tmp_path: Path) -> None:
    store = _make_store(tmp_path)
    eid_old_user = store.append(
        {"kind": "message", "message": {"role": "user", "content": "old user"}}
    )
    eid_old_asst = store.append(
        {"kind": "message", "message": {"role": "assistant", "content": "old reply"}}
    )
    store.append(
        {"kind": "message", "message": {"role": "user", "content": "new what-if"}}
    )
    store.mark_deprecated([eid_old_user, eid_old_asst], "whatif_rerun")

    builder = ContextBuilder(store)
    messages = builder.build_llm_context()

    assert len(messages) == 3
    assert messages[0]["content"].startswith(DEPRECATED_PREFIX)
    assert messages[0]["content"].endswith("old user")
    assert messages[1]["content"].startswith(DEPRECATED_PREFIX)
    # Non-deprecated entry untouched
    assert messages[2]["content"] == "new what-if"
    assert DEPRECATED_PREFIX not in messages[2]["content"]


def test_context_builder_prefixes_list_content(tmp_path: Path) -> None:
    """Tool/structured messages carry content as list of typed parts."""
    store = _make_store(tmp_path)
    eid = store.append(
        {
            "kind": "message",
            "message": {
                "role": "user",
                "content": [
                    {"type": "text", "text": "part1"},
                    {"type": "text", "text": "part2"},
                ],
            },
        }
    )
    store.mark_deprecated([eid], "whatif_rerun")

    messages = ContextBuilder(store).build_llm_context()
    content = messages[0]["content"]
    assert isinstance(content, list)
    # Only the first text part gets the prefix
    assert content[0]["text"].startswith(DEPRECATED_PREFIX)
    assert content[0]["text"].endswith("part1")
    assert content[1]["text"] == "part2"
