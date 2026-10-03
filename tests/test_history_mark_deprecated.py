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
    store = JsonlHistoryStore(tmp_path, local_writes=True)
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
    reloaded = JsonlHistoryStore(tmp_path, local_writes=True)
    assert reloaded.deprecated_ids() == frozenset({eid})
    # Original entry still queryable (not physically removed)
    entries = reloaded.entries()
    assert any(e.get("id") == eid for e in entries)


def test_restore_deprecated_removes_ids_and_persists(tmp_path: Path) -> None:
    store = _make_store(tmp_path)
    eid = store.append({"kind": "message", "message": {"role": "user", "content": "x"}})
    store.mark_deprecated([eid], "whatif_rerun")
    restored = store.restore_deprecated([eid], "whatif_rerun_failed")

    assert restored == [eid]
    assert eid not in store.deprecated_ids()

    reloaded = JsonlHistoryStore(tmp_path, local_writes=True)
    assert eid not in reloaded.deprecated_ids()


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


def test_branch_scoped_deprecated_ids_excludes_unreachable_marks(tmp_path: Path) -> None:
    """rewind 回 what-if rerun 之前的 checkpoint 后，rerun 当时产生的
    mark_deprecated 事件不在新分支的祖先链里，其标注的 id 不该被应用。
    """
    store = _make_store(tmp_path)
    store.append(
        {"kind": "message", "message": {"role": "user", "content": "原始问题"}}
    )
    eid_reply = store.append(
        {"kind": "message", "message": {"role": "assistant", "content": "原始回答"}}
    )
    # 想象用户在这里 "做 what-if rerun"，标记原始回答为 deprecated。
    store.mark_deprecated([eid_reply], "whatif_rerun")
    # rerun 又产出一条新消息（在原链之后）
    store.append(
        {"kind": "message", "message": {"role": "assistant", "content": "重跑后的回答"}}
    )

    # 全局视角仍标记 eid_reply 作废（保留旧行为）
    assert eid_reply in store.deprecated_ids()

    # rewind 视角：branch_tip 指向 eid_reply（rerun 发生前的 checkpoint）
    scoped = store.deprecated_ids(branch_tip=eid_reply)
    assert eid_reply not in scoped, (
        "rerun 的 mark_deprecated 事件不在该 branch 祖先里，不该影响 eid_reply"
    )

    # ContextBuilder 在 rewind 视角下应返回未加作废前缀的原始内容
    messages = ContextBuilder(store).build_llm_context(branch_tip=eid_reply)
    reply_msg = next(m for m in messages if m["content"] == "原始回答")
    assert not reply_msg["content"].startswith(DEPRECATED_PREFIX)


def test_branch_scoped_deprecated_ids_applies_when_mark_is_reachable(tmp_path: Path) -> None:
    """常规视角（branch_tip 指向最新 tip）：mark_deprecated 事件在祖先链里，
    其标注的 id 应该被应用，LLM 看到 `[已作废]` 前缀。
    """
    store = _make_store(tmp_path)
    eid_reply = store.append(
        {"kind": "message", "message": {"role": "assistant", "content": "旧结论"}}
    )
    store.mark_deprecated([eid_reply], "whatif_rerun")
    tip = store.append(
        {"kind": "message", "message": {"role": "assistant", "content": "新结论"}}
    )

    scoped = store.deprecated_ids(branch_tip=tip)
    assert eid_reply in scoped

    messages = ContextBuilder(store).build_llm_context(branch_tip=tip)
    reply_msg = next(m for m in messages if "旧结论" in m["content"])
    assert reply_msg["content"].startswith(DEPRECATED_PREFIX)


def test_branch_scoped_restore_deprecated_overrides_reachable_mark(tmp_path: Path) -> None:
    store = _make_store(tmp_path)
    eid_reply = store.append(
        {"kind": "message", "message": {"role": "assistant", "content": "旧结论"}}
    )
    store.mark_deprecated([eid_reply], "whatif_rerun")
    store.append(
        {"kind": "message", "message": {"role": "assistant", "content": "新结论"}}
    )
    store.restore_deprecated([eid_reply], "whatif_rerun_failed")

    scoped = store.deprecated_ids(branch_tip=store.active_branch)
    assert eid_reply not in scoped

    messages = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)
    old_reply = next(m for m in messages if m["content"] == "旧结论")
    assert not old_reply["content"].startswith(DEPRECATED_PREFIX)
    new_reply = next(m for m in messages if m["content"] == "新结论")
    assert new_reply["content"] == "新结论"
