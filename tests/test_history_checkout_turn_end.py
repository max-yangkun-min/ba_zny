from __future__ import annotations

from pathlib import Path

from blade_agent.host.sessions import JsonlHistoryStore


def _append_message(
    store: JsonlHistoryStore,
    role: str,
    content: str,
    *,
    branch_tip: str | None = None,
) -> str:
    return store.append(
        {
            "kind": "message",
            "message": {"role": role, "content": content},
        },
        branch_tip=branch_tip,
    )


def test_has_children_distinguishes_leaf_from_branch_point(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    assert store.has_children(None) is False  # empty history → no root entry yet
    user = _append_message(store, "user", "问题")
    assistant = _append_message(store, "assistant", "回复")

    assert store.has_children(None) is True       # a root-level entry now exists
    assert store.has_children(user) is True        # assistant is parented on user
    assert store.has_children(assistant) is False  # leaf — safe to overwrite-snapshot


def test_checkout_turn_end_returns_tail_of_current_turn(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    user = _append_message(store, "user", "需求")
    _append_message(store, "assistant", "处理中")
    tool = _append_message(store, "tool", "结果")

    result = store.checkout(user, "turn_end")

    assert result["branch_tip"] == tool
    assert store.active_branch == tool


def test_checkout_turn_end_stops_before_later_compaction(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    user1 = _append_message(store, "user", "第一轮")
    assistant1 = _append_message(store, "assistant", "第一轮回复")
    _append_message(store, "user", "第二轮")
    _append_message(store, "assistant", "第二轮回复")
    compaction = store.append(
        {
            "kind": "compaction",
            "message": {
                "role": "user",
                "content": "<compaction-summary>summary</compaction-summary>",
            },
        }
    )

    result = store.checkout(user1, "turn_end")

    assert compaction != assistant1
    assert result["branch_tip"] == assistant1
    assert store.active_branch == assistant1


def test_checkout_turn_end_uses_checkpoint_branch_only(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    _append_message(store, "user", "根问题")
    root_assistant = _append_message(store, "assistant", "根回复")
    branch_a_user = _append_message(store, "user", "分支A问题")
    branch_a_assistant = _append_message(store, "assistant", "分支A回复")

    sibling_user = _append_message(store, "user", "分支B问题", branch_tip=root_assistant)
    _append_message(store, "assistant", "分支B回复")
    sibling_compaction = _append_message(
        store,
        "user",
        "<compaction-summary>分支B整理</compaction-summary>",
        branch_tip=sibling_user,
    )

    store.checkout(branch_a_assistant, "turn_end")
    result = store.checkout(branch_a_user, "turn_end")

    assert result["branch_tip"] == branch_a_assistant
    assert store.active_branch == branch_a_assistant
    assert store.active_branch != sibling_compaction
