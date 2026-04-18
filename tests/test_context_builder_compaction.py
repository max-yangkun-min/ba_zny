from __future__ import annotations

from pathlib import Path

from blade_agent.host.sessions import ContextBuilder, JsonlHistoryStore


def _append_message(
    store: JsonlHistoryStore,
    role: str,
    content: object,
) -> str:
    return store.append(
        {
            "kind": "message",
            "message": {"role": role, "content": content},
        }
    )


def _append_compaction(
    store: JsonlHistoryStore,
    content: str,
    *,
    start_entry_id: str | None = None,
    end_entry_id: str | None = None,
) -> str:
    data: dict[str, object] = {}
    if start_entry_id is not None and end_entry_id is not None:
        data["summary_range"] = {
            "start_entry_id": start_entry_id,
            "end_entry_id": end_entry_id,
        }
    return store.append(
        {
            "kind": "compaction",
            "message": {"role": "user", "content": content},
            "data": data,
        }
    )


def test_context_builder_without_compaction_keeps_existing_behavior(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    _append_message(store, "user", "first")
    _append_message(store, "assistant", "second")

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert [message["content"] for message in context] == ["first", "second"]


def test_context_builder_keeps_single_latest_compaction_and_following_entries(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    _append_message(store, "user", "before")
    _append_compaction(store, "<compaction-summary>summary</compaction-summary>")
    _append_message(store, "assistant", "after")

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert [message["content"] for message in context] == [
        "<compaction-summary>summary</compaction-summary>",
        "after",
    ]


def test_context_builder_keeps_only_latest_compaction_when_multiple_exist(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    _append_message(store, "user", "before")
    _append_compaction(store, "<compaction-summary>old</compaction-summary>")
    _append_message(store, "assistant", "after-old")
    _append_compaction(store, "<compaction-summary>new</compaction-summary>")
    _append_message(store, "assistant", "after-new")

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert [message["content"] for message in context] == [
        "<compaction-summary>new</compaction-summary>",
        "after-new",
    ]


def test_context_builder_applies_compaction_after_planning_folding(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    store.append({"kind": "planning_enter"})
    _append_message(store, "user", "plan this")
    _append_message(store, "assistant", "draft plan")
    store.append(
        {
            "kind": "planning_summary",
            "message": {"role": "user", "content": "<planning-summary>summary</planning-summary>"},
        }
    )
    store.append({"kind": "planning_exit", "data": {"reason": "done"}})
    _append_message(store, "assistant", "after planning")
    _append_compaction(store, "<compaction-summary>compact</compaction-summary>")
    _append_message(store, "assistant", "after compaction")

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert [message["content"] for message in context] == [
        "<compaction-summary>compact</compaction-summary>",
        "after compaction",
    ]


def test_context_builder_handles_compaction_during_active_planning_segment(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    store.append({"kind": "planning_enter"})
    _append_message(store, "user", "plan this")
    _append_message(store, "assistant", "draft plan")
    _append_compaction(store, "<compaction-summary>compact</compaction-summary>")
    store.append(
        {
            "kind": "planning_summary",
            "message": {"role": "user", "content": "<planning-summary>summary</planning-summary>"},
        }
    )
    store.append({"kind": "planning_exit", "data": {"reason": "done"}})
    _append_message(store, "assistant", "after planning")

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert [message["content"] for message in context] == [
        "<compaction-summary>compact</compaction-summary>",
        "<planning-summary>summary</planning-summary>",
        "after planning",
    ]


def test_context_builder_preserves_kept_tail_when_compaction_is_appended_at_tip(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    early_user = _append_message(store, "user", "early-user")
    early_assistant = _append_message(store, "assistant", "early-assistant")
    _append_message(store, "user", "later-user")
    _append_message(store, "assistant", "later-assistant")
    _append_compaction(
        store,
        "<compaction-summary>summary</compaction-summary>",
        start_entry_id=early_user,
        end_entry_id=early_assistant,
    )

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert [message["content"] for message in context] == [
        "<compaction-summary>summary</compaction-summary>",
        "later-user",
        "later-assistant",
    ]


def test_context_builder_preserves_kept_tail_and_new_turns_after_compaction(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    early_user = _append_message(store, "user", "early-user")
    early_assistant = _append_message(store, "assistant", "early-assistant")
    _append_message(store, "user", "later-user")
    _append_message(store, "assistant", "later-assistant")
    _append_compaction(
        store,
        "<compaction-summary>summary</compaction-summary>",
        start_entry_id=early_user,
        end_entry_id=early_assistant,
    )
    _append_message(store, "user", "new-user")
    _append_message(store, "assistant", "new-assistant")

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert [message["content"] for message in context] == [
        "<compaction-summary>summary</compaction-summary>",
        "later-user",
        "later-assistant",
        "new-user",
        "new-assistant",
    ]


def test_context_builder_uses_latest_compaction_summary_range_when_ranges_overlap(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    early_user = _append_message(store, "user", "early-user")
    early_assistant = _append_message(store, "assistant", "early-assistant")
    first_compaction = _append_compaction(
        store,
        "<compaction-summary>first</compaction-summary>",
        start_entry_id=early_user,
        end_entry_id=early_assistant,
    )
    _append_message(store, "user", "new-user")
    new_assistant = _append_message(store, "assistant", "new-assistant")
    _append_message(store, "user", "keep-user")
    _append_message(store, "assistant", "keep-assistant")
    _append_compaction(
        store,
        "<compaction-summary>second</compaction-summary>",
        start_entry_id=first_compaction,
        end_entry_id=new_assistant,
    )

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert [message["content"] for message in context] == [
        "early-user",
        "early-assistant",
        "<compaction-summary>second</compaction-summary>",
        "keep-user",
        "keep-assistant",
    ]
