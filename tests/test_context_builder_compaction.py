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


def test_context_builder_drops_user_display_content_from_llm_context(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    store.append(
        {
            "kind": "message",
            "message": {
                "role": "user",
                "content": "<system-reminder>use tool</system-reminder>\n\nhello",
                "_display_content": "hello",
            },
        }
    )

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert context == [
        {
            "role": "user",
            "content": "<system-reminder>use tool</system-reminder>\n\nhello",
        }
    ]


def test_context_builder_scopes_archive_replacement_by_entry_id(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    first_tool_id = store.append(
        {
            "kind": "message",
            "message": {"role": "tool", "tool_call_id": "dup", "content": "first"},
        }
    )
    second_tool_id = store.append(
        {
            "kind": "message",
            "message": {"role": "tool", "tool_call_id": "dup", "content": "second"},
        }
    )
    assert first_tool_id != second_tool_id
    store.append(
        {
            "kind": "tool_result_archive",
            "data": {
                "compaction_id": "cmp-inline",
                "archived_tool_calls": [
                    {
                        "entry_id": second_tool_id,
                        "tool_call_id": "dup",
                        "tool_name": "Read",
                        "archive_path": ".agent/artifacts/cmp-inline/read.json",
                        "replacement_content": "[已归档工具结果]\n工具: Read\n预览: second",
                    }
                ],
            },
        }
    )

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert context[-2]["content"] == "first"
    assert context[-1]["content"].startswith("[已归档工具结果]")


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
