from __future__ import annotations

from pathlib import Path

from tests._helpers.history import without_timestamps

from blade_agent.host.sessions import ContextBuilder, JsonlHistoryStore


def _append_message(
    store: JsonlHistoryStore,
    role: str,
    content: object,
    *,
    loop_name: str = "root",
    tool_calls: list[dict[str, object]] | None = None,
    tool_call_id: str | None = None,
) -> str:
    message: dict[str, object] = {"role": role, "content": content}
    if tool_calls is not None:
        message["tool_calls"] = tool_calls
    if tool_call_id is not None:
        message["tool_call_id"] = tool_call_id
    return store.append(
        {
            "kind": "message",
            "loop_name": loop_name,
            "message": message,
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
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    entry_id = store.append(
        {
            "kind": "message",
            "message": {
                "role": "user",
                "content": "<system-reminder>use tool</system-reminder>\n\nhello",
                "_display_content": "hello",
            },
        }
    )

    context = without_timestamps(ContextBuilder(store).build_llm_context(branch_tip=store.active_branch))

    assert context == [
        {
            "role": "user",
            "content": "<system-reminder>use tool</system-reminder>\n\nhello",
            "_entry_id": entry_id,
        }
    ]


def test_context_builder_restores_private_runtime_content(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    entry_id = store.append(
        {
            "kind": "message",
            "message": {
                "role": "user",
                "content": "帮我填写当前网页",
                "_display_content": "帮我填写当前网页",
                "_runtime_content": "[浏览器助手运行协议]\n\n帮我填写当前网页",
            },
        }
    )

    context = without_timestamps(ContextBuilder(store).build_llm_context(branch_tip=store.active_branch))

    assert context == [
        {
            "role": "user",
            "content": "[浏览器助手运行协议]\n\n帮我填写当前网页",
            "_entry_id": entry_id,
        }
    ]


def test_context_builder_excludes_child_loop_messages_from_root_context(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    _append_message(store, "user", "start")
    _append_message(
        store,
        "assistant",
        "fork",
        tool_calls=[
            {
                "id": "fork-call",
                "type": "function",
                "function": {"name": "Agent", "arguments": "{}"},
            }
        ],
    )
    _append_message(
        store,
        "assistant",
        "child bash",
        loop_name="agent:child",
        tool_calls=[
            {
                "id": "child-bash",
                "type": "function",
                "function": {"name": "Bash", "arguments": "{}"},
            }
        ],
    )
    _append_message(
        store,
        "tool",
        "child output",
        loop_name="agent:child",
        tool_call_id="child-bash",
    )
    _append_message(store, "assistant", "child done", loop_name="agent:child")
    _append_message(store, "tool", "fork output", tool_call_id="fork-call")
    _append_message(
        store,
        "assistant",
        "ask",
        tool_calls=[
            {
                "id": "ask-call",
                "type": "function",
                "function": {"name": "AskUserQuestion", "arguments": "{}"},
            }
        ],
    )
    store.append(
        {
            "kind": "ask_user_answer",
            "loop_name": "root",
            "data": {"tool_call_id": "ask-call", "answer": "continue"},
        }
    )

    context_entries = ContextBuilder(store).build_llm_context_entries(
        branch_tip=store.active_branch
    )
    context = without_timestamps(ContextBuilder(store).build_llm_context(branch_tip=store.active_branch))

    assert {entry.get("loop_name") for entry in context_entries} == {"root"}
    assert [message.get("role") for message in context] == [
        "user",
        "assistant",
        "tool",
        "assistant",
        "tool",
    ]
    assert [message.get("tool_call_id") for message in context if message.get("role") == "tool"] == [
        "fork-call",
        "ask-call",
    ]
    assert all("child-bash" not in str(message) for message in context)


def test_context_builder_removes_orphaned_tool_messages(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    _append_message(store, "tool", "orphan output", tool_call_id="missing-call")
    _append_message(store, "user", "continue")
    _append_message(
        store,
        "assistant",
        "",
        tool_calls=[
            {
                "id": "expected-call",
                "type": "function",
                "function": {"name": "Read", "arguments": "{}"},
            }
        ],
    )
    _append_message(store, "tool", "wrong output", tool_call_id="other-call")

    context = without_timestamps(ContextBuilder(store).build_llm_context(branch_tip=store.active_branch))

    assert [message.get("role") for message in context] == ["user", "assistant", "tool"]
    assert context[-1]["tool_call_id"] == "expected-call"
    assert "执行已被中止" in context[-1]["content"]


def test_context_builder_compaction_endpoint_in_child_loop_preserves_root_tail(
    tmp_path: Path,
) -> None:
    """compaction.summary_range 端点指向 child loop entry 时，root 过滤
    不能让 _apply_compaction_folding 找不到端点而回退到截断后段。"""
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    root_user_id = _append_message(store, "user", "root start")
    child_assistant_id = _append_message(
        store,
        "assistant",
        "child internal",
        loop_name="agent:child",
    )
    _append_compaction(
        store,
        "summary of root + child",
        start_entry_id=root_user_id,
        end_entry_id=child_assistant_id,
    )
    _append_message(store, "user", "root after compaction")
    _append_message(store, "assistant", "root reply")

    context = without_timestamps(ContextBuilder(store).build_llm_context(branch_tip=store.active_branch))

    assert [m.get("role") for m in context] == ["user", "user", "assistant"]
    assert context[0]["content"] == "summary of root + child"
    assert context[1]["content"] == "root after compaction"
    assert context[2]["content"] == "root reply"


def test_context_builder_scopes_archive_replacement_by_entry_id(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    _append_message(
        store,
        "assistant",
        "",
        tool_calls=[
            {
                "id": "dup",
                "type": "function",
                "function": {"name": "Read", "arguments": "{}"},
            }
        ],
    )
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

    context = without_timestamps(ContextBuilder(store).build_llm_context(branch_tip=store.active_branch))

    assert context[-2]["content"] == "first"
    assert context[-1]["content"].startswith("[已归档工具结果]")


def test_context_builder_keeps_only_latest_compaction_when_multiple_exist(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    _append_message(store, "user", "before")
    _append_compaction(store, "<compaction-summary>old</compaction-summary>")
    _append_message(store, "assistant", "after-old")
    _append_compaction(store, "<compaction-summary>new</compaction-summary>")
    _append_message(store, "assistant", "after-new")

    context = without_timestamps(ContextBuilder(store).build_llm_context(branch_tip=store.active_branch))

    assert [message["content"] for message in context] == [
        "<compaction-summary>new</compaction-summary>",
        "after-new",
    ]


def test_context_builder_preserves_kept_tail_and_new_turns_after_compaction(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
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

    context = without_timestamps(ContextBuilder(store).build_llm_context(branch_tip=store.active_branch))

    assert [message["content"] for message in context] == [
        "<compaction-summary>summary</compaction-summary>",
        "later-user",
        "later-assistant",
        "new-user",
        "new-assistant",
    ]


def test_context_builder_uses_latest_compaction_summary_range_when_ranges_overlap(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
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

    context = without_timestamps(ContextBuilder(store).build_llm_context(branch_tip=store.active_branch))

    assert [message["content"] for message in context] == [
        "early-user",
        "early-assistant",
        "<compaction-summary>second</compaction-summary>",
        "keep-user",
        "keep-assistant",
    ]


def test_context_builder_ignores_cancelled_or_skipped_compaction(tmp_path: Path) -> None:
    for status in ("interrupted", "skipped", "failed"):
        store = JsonlHistoryStore(tmp_path / status, local_writes=True)
        _append_message(store, "user", "before")
        _append_message(store, "assistant", "answer")
        store.append(
            {
                "kind": "compaction",
                "loop_name": "root",
                "data": {"trigger": "manual", "status": status},
            }
        )
        _append_message(store, "user", "after")

        context = without_timestamps(ContextBuilder(store).build_llm_context(branch_tip=store.active_branch))

        assert [message["content"] for message in context] == ["before", "answer", "after"]


def test_complete_replacement_context_removes_old_model_text() -> None:
    from blade_agent.host.sessions.context import ContextBuilder

    source = {"kind": "selection", "key": "current", "data": {"replace_previous": True}}
    entries = [
        {"kind": "context", "source": source, "message": {"role": "user", "content": "old private document"}},
        {"kind": "message", "message": {"role": "user", "content": "new question"}},
        {"kind": "context", "source": source, "message": {"role": "user", "content": "selected document unavailable"}},
    ]
    messages = ContextBuilder._entries_to_messages(entries)
    assert [message["content"] for message in messages] == ["new question", "selected document unavailable"]
    assert entries[0]["message"]["content"] == "old private document"


def test_role_removal_preserves_model_message_prefix() -> None:
    source = {"kind": "agent-instructions", "key": "solution"}
    entries = [
        {"kind": "context", "source": source, "message": {"role": "user", "content": "OLD_ROLE_RULE"}},
        {"kind": "message", "message": {"role": "user", "content": "business facts"}},
        {"kind": "context", "source": source, "data": {"action": "removed"}, "message": {"role": "user", "content": "This context has been removed"}},
    ]
    messages = ContextBuilder._entries_to_messages(entries)
    assert messages[:2] == ContextBuilder._entries_to_messages(entries[:2])
    assert messages[-1]["content"] == "This context has been removed"
    assert entries[0]["message"]["content"] == "OLD_ROLE_RULE"


def test_forced_compaction_folds_message_context_but_keeps_session_context() -> None:
    entries = [
        {"id": "start", "kind": "message"},
        {"id": "legacy", "kind": "context", "source": {"kind": "application-attachments"}},
        {"id": "scoped", "kind": "context", "source": {"scope": "message"}},
        {"id": "session", "kind": "context", "source": {"kind": "agent-instructions"}},
        {"id": "diff", "kind": "context", "source": {"form": "diff"}},
        {"id": "end", "kind": "message"},
        {
            "id": "summary",
            "kind": "compaction",
            "data": {
                "trigger": "forced_retry",
                "summary_range": {"start_entry_id": "start", "end_entry_id": "end"},
            },
        },
    ]
    folded = ContextBuilder._apply_compaction_folding(entries)
    assert [entry["id"] for entry in folded] == ["summary", "session", "diff"]
    assert len(entries) == 7


def test_completed_plan_discards_internal_compaction_after_final_summary(tmp_path: Path) -> None:
    builder = ContextBuilder(JsonlHistoryStore(tmp_path / "session", local_writes=True))
    entries = [
        {"id": "before", "kind": "message"},
        {"id": "enter", "kind": "planning_enter"},
        {"id": "draft", "kind": "message"},
        {"id": "compact", "kind": "compaction"},
        {"id": "exit", "kind": "planning_exit"},
        {"id": "final", "kind": "planning_summary"},
    ]
    for end in (4, 5):
        assert [entry["id"] for entry in builder._apply_planning_folding(entries[:end])] == [
            "before", "draft", "compact"
        ]
    assert [entry["id"] for entry in builder._apply_planning_folding(entries)] == ["before", "final"]


def test_summary_restores_retained_archived_result() -> None:
    entries = [
        {"id": "result", "kind": "message", "message": {"role": "tool", "content": "RAW_LARGE_RESULT"}},
        {"kind": "compaction", "data": {"archived_tool_calls": [
            {"entry_id": "result", "replacement_content": "READABLE_FILE_REF"}
        ]}},
    ]
    restored = ContextBuilder._apply_tool_result_archives(entries)
    assert restored[0]["message"]["content"] == "READABLE_FILE_REF"
    assert entries[0]["message"]["content"] == "RAW_LARGE_RESULT"
