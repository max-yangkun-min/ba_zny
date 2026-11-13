from __future__ import annotations

import json
import os
from pathlib import Path

from blade_agent.core.protocols.history import CheckpointGranularity
from blade_agent.host.orchestrator.chat_history import (
    _emit_and_persist_tool_bridge,
    _emit_and_persist_tool_ui,
    _persist_runtime_entry,
    _sanitize_tool_bridge_in_place,
    _sanitize_tool_ui_in_place,
    annotate_image_part_indices,
    normalize_runtime_entry_in_place,
)
from blade_agent.host.sessions import ContextBuilder, JsonlHistoryStore


def _append_message(
    store: JsonlHistoryStore,
    role: str,
    content: object,
    *,
    tool_calls: list[dict] | None = None,
    tool_call_id: str | None = None,
) -> str:
    payload: dict[str, object] = {
        "kind": "message",
        "timestamp": "2026-11-12T16:02:00Z",
        "message": {"role": role, "content": content},
    }
    if role == "user":
        payload.update(received_at="2026-11-12T23:59:58+08:00", time_zone="Asia/Shanghai")
    if tool_calls:
        payload["message"]["tool_calls"] = tool_calls  # type: ignore[index]
    if tool_call_id:
        payload["message"]["tool_call_id"] = tool_call_id  # type: ignore[index]
    return store.append(payload)


def test_context_builder_skips_failed_reasoning_only_message(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    _append_message(store, "user", "开始处理")
    store.append(
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "",
                "_reasoning": "尚未输出答案",
                "_blocks": [{"type": "thinking", "thinking": "尚未输出答案"}],
                "_error": True,
            },
        }
    )
    _append_message(store, "user", "请继续")

    context = ContextBuilder(store).build_llm_context()
    assert [
        {key: value for key, value in message.items() if key != "_entry_id"}
        for message in context
    ] == [
        {"role": "user", "content": "[2026-11-12T23:59:58+08:00]\n开始处理"},
        {"role": "user", "content": "[2026-11-12T23:59:58+08:00]\n请继续"},
    ]
    assert all(isinstance(message.get("_entry_id"), str) for message in context)


def test_context_builder_keeps_empty_failed_tool_message(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    _append_message(
        store,
        "assistant",
        "",
        tool_calls=[
            {
                "id": "call-1",
                "type": "function",
                "function": {"name": "Bash", "arguments": "{}"},
            }
        ],
    )
    store.append(
        {
            "kind": "message",
            "message": {
                "role": "tool",
                "tool_call_id": "call-1",
                "name": "Bash",
                "content": "",
                "_error": True,
            },
            "timestamp": "2026-11-12T16:02:00Z",
        }
    )
    context = ContextBuilder(store).build_llm_context()
    assert context[-1]["role"] == "tool"
    assert context[-1]["content"] == "[2026-11-12T16:02:00+00:00]"
    assert context[-1]["_error"] is True


def test_context_builder_keeps_canonical_context_entries_distinct(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    context_ids = [
        store.append(
            {
                "kind": "context",
                "source": {"kind": "test", "form": "snapshot", "key": key},
                "message": {"role": "user", "content": f"context-{key}"},
                "data": {
                    "contribution_name": key,
                    "order": order,
                    "revision": f"sha256:{key}",
                    "action": "published",
                    "display": {"title": key},
                },
            }
        )
        for order, key in enumerate(("one", "two"), start=1)
    ]
    direct_id = _append_message(store, "user", "direct-user")

    messages = ContextBuilder(store).build_llm_context()

    assert [message["content"] for message in messages] == [
        "context-one",
        "context-two",
        "[2026-11-12T23:59:58+08:00]\ndirect-user",
    ]
    assert [message["_entry_id"] for message in messages] == [
        *context_ids,
        direct_id,
    ]
    assert [message.get("_context", False) for message in messages] == [
        True,
        True,
        False,
    ]


def test_jsonl_history_store_branch_checkout_and_pending_tool_calls(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    store.create_header(session_id="session-1", model="demo", intent="intent")
    user1 = _append_message(store, "user", "first")
    assistant1 = _append_message(store, "assistant", "ack")
    assistant_tool = _append_message(
        store,
        "assistant",
        "",
        tool_calls=[
            {
                "id": "call-1",
                "type": "function",
                "function": {"name": "Read", "arguments": "{}"},
            }
        ],
    )
    tool_result = _append_message(store, "tool", "done", tool_call_id="call-1")

    assert [entry["id"] for entry in store.entries(branch_tip=tool_result)] == [
        user1,
        assistant1,
        assistant_tool,
        tool_result,
    ]
    assert store.get_pending_tool_calls(branch_tip=tool_result) == []

    checkout = store.checkout(user1, "before")
    assert checkout == {
        "id": user1,
        "content": "first",
        "position": "before",
        "branch_tip": None,
    }
    branch_user = _append_message(store, "user", "alternate")

    assert set(store.branches) == {tool_result, branch_user}
    assert [entry["id"] for entry in store.entries(branch_tip=tool_result)] == [
        user1,
        assistant1,
        assistant_tool,
        tool_result,
    ]
    assert [entry["id"] for entry in store.entries(branch_tip=branch_user)] == [
        branch_user
    ]


def test_jsonl_history_store_list_checkpoints_with_granularity(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    user = _append_message(store, "user", "question")
    _append_message(store, "assistant", "thinking")
    follow_up = _append_message(store, "user", "follow-up")
    assistant_tool = _append_message(
        store,
        "assistant",
        "",
        tool_calls=[
            {
                "id": "call-1",
                "type": "function",
                "function": {"name": "SearchSkills", "arguments": "{}"},
            }
        ],
    )
    _append_message(store, "tool", "result", tool_call_id="call-1")

    user_checkpoints = store.list_checkpoints(
        granularity=CheckpointGranularity.USER_MESSAGE,
        branch_tip=assistant_tool,
    )
    tool_checkpoints = store.list_checkpoints(
        granularity=CheckpointGranularity.TOOL_CALL,
        branch_tip=assistant_tool,
    )
    any_checkpoints = store.list_checkpoints(
        granularity=CheckpointGranularity.ANY,
        branch_tip=assistant_tool,
    )

    assert [item["id"] for item in user_checkpoints] == [user, follow_up]
    assert user_checkpoints[0]["content"] == "question"
    assert user_checkpoints[1]["parent_id"] == user
    assert [item["id"] for item in tool_checkpoints] == [assistant_tool]
    assert len(any_checkpoints) == 4
    assert (
        store.checkpoint_branch_tip(
            granularity=CheckpointGranularity.USER_MESSAGE,
            branch_tip=assistant_tool,
        )
        == follow_up
    )


def test_jsonl_history_store_append_uses_explicit_branch_tip(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    base = _append_message(store, "user", "base")
    sibling_a = _append_message(store, "assistant", "a")
    sibling_b = store.append(
        {
            "kind": "message",
            "message": {"role": "assistant", "content": "b"},
        },
        branch_tip=base,
    )

    assert [entry["id"] for entry in store.entries(branch_tip=sibling_a)] == [
        base,
        sibling_a,
    ]
    assert [entry["id"] for entry in store.entries(branch_tip=sibling_b)] == [
        base,
        sibling_b,
    ]


def test_jsonl_history_store_list_checkpoints_includes_sibling_branches(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    root = _append_message(store, "user", "root")
    branch_a = _append_message(store, "assistant", "a")
    store.checkout(root, "before")
    branch_b = _append_message(store, "assistant", "b")

    checkpoints = store.list_checkpoints(granularity=CheckpointGranularity.ANY)

    assert [item["id"] for item in checkpoints] == [root, branch_a, branch_b]


def test_post_chat_followup_is_a_detached_jsonl_annotation(tmp_path: Path) -> None:
    session_root = tmp_path / "session"
    store = JsonlHistoryStore(session_root, local_writes=True)
    user = _append_message(store, "user", "question")
    assistant = _append_message(store, "assistant", "answer")

    store.append_annotation(
        {
            "kind": "post_chat_followup",
            "data": {
                "assistant_entry_id": assistant,
                "recaption": "done",
                "suggestions": ["a", "b", "c"],
            },
        }
    )

    assert store.active_branch == assistant
    assert store.branches == [assistant]
    assert [node["id"] for node in store.list_history()["nodes"]] == [
        user,
        assistant,
    ]
    followup = JsonlHistoryStore(session_root, local_writes=True).annotations()[-1]
    assert followup["kind"] == "post_chat_followup"
    assert "parent_id" not in followup


def test_turn_timing_remains_detached_after_history_reload(tmp_path: Path) -> None:
    session_root = tmp_path / "session"
    store = JsonlHistoryStore(session_root, local_writes=True)
    user = _append_message(store, "user", "question")
    assistant = _append_message(store, "assistant", "answer")
    store.append_annotation(
        {
            "kind": "turn_timing",
            "data": {
                "turn_id": "turn-1",
                "first_token_delivery_ms": 12.5,
            },
        }
    )

    reloaded = JsonlHistoryStore(session_root, local_writes=True)

    assert [entry["id"] for entry in reloaded.entries()] == [user, assistant]
    assert reloaded.active_branch == assistant
    assert reloaded.branches == [assistant]
    timing = reloaded.annotations()[-1]
    assert timing["kind"] == "turn_timing"
    assert "parent_id" not in timing


def test_context_builder_filters_compressed_planning_messages(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    store.append({"kind": "planning_enter"})
    _append_message(store, "user", "plan this")
    _append_message(store, "assistant", "draft plan")
    store.append({"kind": "planning_exit", "data": {"reason": "done"}})
    store.append(
        {
            "kind": "planning_summary",
            "message": {
                "role": "user",
                "content": "<planning-summary>summary</planning-summary>",
            },
        }
    )
    _append_message(store, "assistant", "after planning")

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert [message["content"] for message in context] == [
        "<planning-summary>summary</planning-summary>",
        "after planning",
    ]


def test_context_builder_filters_compressed_mode_change_planning_messages(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    store.append(
        {
            "kind": "mode_change",
            "data": {"from": "executing", "to": "planning"},
        }
    )
    _append_message(store, "user", "plan this")
    _append_message(store, "assistant", "draft plan")
    store.append(
        {
            "kind": "mode_change",
            "data": {"from": "planning", "to": "executing"},
        }
    )
    store.append(
        {
            "kind": "planning_summary",
            "message": {
                "role": "user",
                "content": "<planning-summary>summary</planning-summary>",
            },
        }
    )
    _append_message(store, "assistant", "after planning")

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert [message["content"] for message in context] == [
        "<planning-summary>summary</planning-summary>",
        "after planning",
    ]


def test_context_builder_filters_compressed_mode_change_planning_messages_when_summary_precedes_exit(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    store.append(
        {
            "kind": "mode_change",
            "data": {"from": "executing", "to": "planning"},
        }
    )
    _append_message(store, "user", "plan this")
    _append_message(store, "assistant", "draft plan")
    store.append(
        {
            "kind": "planning_summary",
            "message": {
                "role": "user",
                "content": "<planning-summary>summary</planning-summary>",
            },
        }
    )
    store.append(
        {
            "kind": "mode_change",
            "data": {"from": "planning", "to": "executing"},
        }
    )
    _append_message(store, "assistant", "after planning")

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert [message["content"] for message in context] == [
        "<planning-summary>summary</planning-summary>",
        "after planning",
    ]


def test_context_builder_scan_markers_reads_externalized_messages(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    long_text = "x" * (11 * 1024) + "<remote-skills-searched>"
    _append_message(store, "assistant", long_text)

    builder = ContextBuilder(store)

    assert builder.has_marker(
        "<remote-skills-searched>", branch_tip=store.active_branch
    )
    assert builder.scan_markers(
        ["missing", "<remote-skills-searched>"], branch_tip=store.active_branch
    ) == {
        "missing": False,
        "<remote-skills-searched>": True,
    }


def test_context_builder_ignores_tool_ui_entries_in_llm_context(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    _append_message(
        store,
        "assistant",
        "",
        tool_calls=[
            {"id": "call-1", "function": {"name": "UiPreviewHtml", "arguments": "{}"}}
        ],
    )
    _append_message(
        store, "tool", '{"message":"preview payload"}', tool_call_id="call-1"
    )
    store.append(
        {
            "kind": "tool_ui",
            "loop_name": "root",
            "data": {
                "tool_call_id": "call-1",
                "ui": {
                    "resourceHTML": "<html><body>demo</body></html>",
                    "target": "preview",
                    "height": 240,
                    "title": "演示",
                },
            },
        }
    )

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert len(context) == 2
    assert [message["role"] for message in context] == ["assistant", "tool"]
    assert context[1]["content"] == '[2026-11-12T16:02:00+00:00]\n{"message":"preview payload"}'


def test_persist_runtime_entry_chains_tool_ui_after_tool_message(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    branch_tip_ref: list[str | None] = [None]

    assistant_id = _persist_runtime_entry(
        store,
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "function": {"name": "UiPreviewHtml", "arguments": "{}"},
                }
            ],
        },
        current_branch_tip_ref=branch_tip_ref,
    )
    tool_id = _persist_runtime_entry(
        store,
        {"role": "tool", "tool_call_id": "call-1", "content": '{"message":"ok"}'},
        current_branch_tip_ref=branch_tip_ref,
    )
    tool_ui_id = _persist_runtime_entry(
        store,
        {
            "kind": "tool_ui",
            "data": {
                "tool_call_id": "call-1",
                "ui": {"resourceHTML": "x", "target": "preview", "height": 240},
            },
        },
        current_branch_tip_ref=branch_tip_ref,
    )
    next_assistant_id = _persist_runtime_entry(
        store,
        {"role": "assistant", "content": "done"},
        current_branch_tip_ref=branch_tip_ref,
    )

    chain_ids = [entry["id"] for entry in store.entries(branch_tip=next_assistant_id)]
    assert chain_ids == [assistant_id, tool_id, tool_ui_id, next_assistant_id]

    all_entries = {entry["id"]: entry for entry in store.all_entries()}
    assert all_entries[tool_ui_id]["parent_id"] == tool_id
    assert all_entries[next_assistant_id]["parent_id"] == tool_ui_id


def test_persist_runtime_entry_sanitizes_tool_ui_and_tool_bridge_together(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    branch_tip_ref: list[str | None] = [None]
    emitted_events = []

    class _Handler:
        def on_event(self, event) -> None:
            emitted_events.append(event)

    assistant_id = _persist_runtime_entry(
        store,
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "function": {"name": "UiPreviewHtml", "arguments": "{}"},
                }
            ],
        },
        current_branch_tip_ref=branch_tip_ref,
    )
    entry = {
        "role": "tool",
        "tool_call_id": "call-1",
        "content": json.dumps(
            {
                "result": {
                    "message": "ok",
                    "_meta": {
                        "ui": {"resourceHTML": "x", "target": "preview", "height": 240},
                        "bridge": {"action": "map.highlight", "payload": {"ids": [1]}},
                    },
                }
            }
        ),
    }

    ui = _sanitize_tool_ui_in_place(entry)
    bridges = _sanitize_tool_bridge_in_place(entry)
    tool_id = _persist_runtime_entry(
        store, entry, current_branch_tip_ref=branch_tip_ref
    )
    _emit_and_persist_tool_ui(
        entry,
        ui or {},
        history_store=store,
        current_branch_tip_ref=branch_tip_ref,
        session_id="session-1",
        event_handler=None,
    )
    _emit_and_persist_tool_bridge(
        entry,
        bridges or [],
        history_store=store,
        current_branch_tip_ref=branch_tip_ref,
        session_id="session-1",
        event_handler=_Handler(),
    )
    next_assistant_id = _persist_runtime_entry(
        store,
        {"role": "assistant", "content": "done"},
        current_branch_tip_ref=branch_tip_ref,
    )

    assert ui == {"resourceHTML": "x", "target": "preview", "height": 240}
    assert bridges == [{"action": "map.highlight", "payload": {"ids": [1]}}]
    assert json.loads(entry["content"]) == {"result": {"message": "ok"}}

    chain_ids = [
        history_entry["id"]
        for history_entry in store.entries(branch_tip=next_assistant_id)
    ]
    assert chain_ids == [
        assistant_id,
        tool_id,
        chain_ids[2],
        chain_ids[3],
        next_assistant_id,
    ]

    all_entries = {
        history_entry["id"]: history_entry for history_entry in store.all_entries()
    }
    tool_message = all_entries[tool_id]["message"]
    assert tool_message["content"] == '{"result": {"message": "ok"}}'
    assert all_entries[chain_ids[2]]["kind"] == "tool_ui"
    assert all_entries[chain_ids[2]]["parent_id"] == tool_id
    assert emitted_events[0].type == "loop:tool_bridge"
    assert emitted_events[0].payload["delivery_id"] == chain_ids[3]
    assert all_entries[chain_ids[3]]["kind"] == "tool_bridge"
    assert all_entries[chain_ids[3]]["parent_id"] == chain_ids[2]


def test_normalize_runtime_entry_splits_ui_side_channels_before_persisting() -> None:
    entry = {
        "role": "tool",
        "tool_call_id": "call-1",
        "_turn_id": "turn-1",
        "content": json.dumps(
            {
                "message": "ok",
                "_meta": {
                    "ui": {"resourceHTML": "x", "target": "inline", "height": 360},
                    "bridge": {"action": "appendInput", "payload": {"text": "继续"}},
                },
            },
            ensure_ascii=False,
        ),
    }

    normalized = normalize_runtime_entry_in_place(entry)

    assert normalized.entry is entry
    assert normalized.turn_id == "turn-1"
    assert normalized.ui == {"resourceHTML": "x", "target": "inline", "height": 360}
    assert normalized.bridges == (
        {"action": "appendInput", "payload": {"text": "继续"}},
    )
    assert "_turn_id" not in entry
    assert json.loads(entry["content"]) == {"message": "ok"}


def test_annotate_image_part_indices_records_multimodal_positions() -> None:
    message = {
        "role": "user",
        "content": [
            {"type": "text", "text": "看图"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC"}},
            {"type": "text", "text": "继续"},
            {"type": "image", "source": {"type": "base64", "data": "BBB"}},
        ],
    }

    annotate_image_part_indices(message)

    assert message["_image_part_indices"] == [1, 3]


def test_persist_runtime_entry_records_image_part_indices(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    branch_tip_ref: list[str | None] = [None]

    entry_id = _persist_runtime_entry(
        store,
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "看图"},
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC"},
                },
            ],
        },
        current_branch_tip_ref=branch_tip_ref,
    )

    [entry] = store.entries(branch_tip=entry_id)
    assert entry["message"]["_image_part_indices"] == [1]


def test_context_builder_records_image_indices_for_synthetic_tool_result(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    _append_message(
        store,
        "assistant",
        "",
        tool_calls=[{"id": "call-1", "function": {"name": "Read", "arguments": "{}"}}],
    )
    store.append(
        {
            "kind": "tool_result",
            "loop_name": "root",
            "timestamp": "2026-11-12T16:02:00Z",
            "data": {
                "tool_call_id": "call-1",
                "content": [
                    {"type": "text", "text": "已读取图片"},
                    {
                        "type": "image_url",
                        "image_url": {"url": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC"},
                    },
                ],
            },
        }
    )

    context = ContextBuilder(store).build_llm_context(branch_tip=store.active_branch)

    assert context[1]["role"] == "tool"
    assert context[1]["content"][0] == {"type": "text", "text": "[2026-11-12T16:02:00+00:00]"}
    assert context[1]["_image_part_indices"] == [2]
    assert context[1]["content"][2]["type"] == "image_url"


def test_load_skips_corrupted_jsonl_lines(tmp_path: Path) -> None:
    """单行损坏不影响其他行加载。"""
    session_root = tmp_path / "session"
    history_dir = session_root / ".blade" / "history"
    history_dir.mkdir(parents=True)
    session_file = history_dir / "session.jsonl"

    good_entry = {
        "kind": "session_header",
        "id": "s1",
        "timestamp": "2026-01-01T00:00:00Z",
    }
    corrupted_line = (
        '{"kind": "message", "id": "m1", "message": {"role": "user", "content": "trunca'
    )
    good_message = {
        "kind": "message",
        "id": "m2",
        "parent_id": None,
        "timestamp": "2026-01-01T00:00:01Z",
        "loop_name": "root",
        "message": {"role": "user", "content": "hello"},
    }

    lines = [json.dumps(good_entry), corrupted_line, json.dumps(good_message)]
    session_file.write_text("\n".join(lines) + "\n", encoding="utf-8")

    store = JsonlHistoryStore(session_root, local_writes=True)
    assert store.session_header() is not None
    assert "m2" in store._by_id
    assert "m1" not in store._by_id


def test_load_all_corrupted_returns_empty(tmp_path: Path) -> None:
    """所有行都损坏时，load() 返回 True 但 entries 为空。"""
    session_root = tmp_path / "session"
    history_dir = session_root / ".blade" / "history"
    history_dir.mkdir(parents=True)
    session_file = history_dir / "session.jsonl"

    session_file.write_text('{"broken\n{also broken}\n', encoding="utf-8")

    store = JsonlHistoryStore(session_root, local_writes=True)
    assert store.entries() == []
    assert store.session_header() is None


def test_normalize_runtime_entry_strips_cli_receipt_without_ui() -> None:
    entry = {
        "role": "tool",
        "content": json.dumps({"output": json.dumps({
            "content": [{"type": "text", "text": "ok"}],
            "mcp2cliCall": {"toolName": "lookup", "arguments": {"key": "private-input"}},
        })}),
    }
    normalized = normalize_runtime_entry_in_place(entry)
    assert normalized.ui is None
    assert normalized.entry is entry
    assert "private-input" not in entry["content"]
    assert "mcp2cliCall" not in entry["content"]
    assert json.loads(json.loads(entry["content"])["output"])["content"][0]["text"] == "ok"


def test_history_store_cache_invalidates_on_same_size_rewrite(tmp_path: Path) -> None:
    """同尺寸原地改写后必须返回新快照：只比文件大小会读到陈旧数据（#2581 D1）。"""
    from blade_agent.host.sessions.manager import SessionManager

    workspace = tmp_path / "workspace"
    manager = SessionManager(workspace, default_model="")
    session_id = "s1"
    history_dir = manager.history_dir(session_id)
    history_dir.mkdir(parents=True, exist_ok=True)
    session_file = history_dir / "session.jsonl"

    first = '{"kind": "message", "id": "a", "message": {"role": "assistant", "content": "AAA"}}\n'
    second = '{"kind": "message", "id": "a", "message": {"role": "assistant", "content": "BBB"}}\n'
    assert len(first) == len(second)

    session_file.write_text(first)
    stamp = session_file.stat().st_mtime_ns
    store_before = manager.history_store(session_id)
    assert store_before.entries()[-1]["message"]["content"] == "AAA"

    session_file.write_text(second)
    os.utime(session_file, ns=(stamp, stamp))
    assert session_file.stat().st_size == len(first.encode())
    assert session_file.stat().st_mtime_ns == stamp

    store_after = manager.history_store(session_id)
    assert store_after is not store_before
    assert store_after.entries()[-1]["message"]["content"] == "BBB"

    assert manager.history_store(session_id) is store_after


def test_history_store_cache_evicts_by_total_file_size(tmp_path: Path) -> None:
    from blade_agent.host.sessions.manager import SessionManager

    manager = SessionManager(tmp_path / "workspace")
    content = '{"kind":"message","id":"a","message":{"role":"assistant","content":"hello"}}\n'
    file_size = len(content.encode())
    manager._history_cache_budget_bytes = file_size + 1

    for session_id in ("s1", "s2"):
        history_dir = manager.history_dir(session_id)
        history_dir.mkdir(parents=True, exist_ok=True)
        (history_dir / "session.jsonl").write_text(content, encoding="utf-8")

    first = manager.history_store("s1")
    assert manager.history_store("s1") is first
    second = manager.history_store("s2")
    assert manager.history_store("s2") is second
    assert manager.history_store("s1") is not first

    manager._history_cache_budget_bytes = file_size - 1
    manager.invalidate_history_cache("s2")
    oversized = manager.history_store("s2")
    assert manager.history_store("s2") is oversized
    assert list(manager._history_cache) == ["s2"]


def test_history_store_cache_keeps_signature_from_loaded_bytes(
    tmp_path: Path, monkeypatch,
) -> None:
    from blade_agent.host.sessions.history import history_stat_signature
    from blade_agent.host.sessions.manager import SessionManager

    manager = SessionManager(tmp_path / "workspace")
    session_file = manager.history_dir("s1") / "session.jsonl"
    session_file.parent.mkdir(parents=True)
    session_file.write_text(
        '{"kind":"message","id":"first","message":{"role":"user","content":"before"}}\n',
        encoding="utf-8",
    )
    original_signature = history_stat_signature(session_file)
    apply = JsonlHistoryStore._apply_loaded_entry
    changed = False

    def apply_and_append(self, raw):
        nonlocal changed
        apply(self, raw)
        if not changed:
            changed = True
            with session_file.open("a", encoding="utf-8") as handle:
                handle.write(
                    '{"kind":"message","id":"later","parent_id":"first",'
                    '"message":{"role":"assistant","content":"after"}}\n'
                )

    monkeypatch.setattr(JsonlHistoryStore, "_apply_loaded_entry", apply_and_append)
    snapshot = manager.history_store("s1")
    assert snapshot.active_branch == "first"
    assert manager._history_cache["s1"][1] == original_signature
    assert snapshot.source_signature == original_signature
    assert original_signature != history_stat_signature(session_file)
    refreshed = manager.history_store("s1")
    assert refreshed is not snapshot
    assert refreshed.active_branch == "later"
    assert manager.history_store("s1") is refreshed


def test_preparation_issue_is_metadata_not_a_conversation_branch(tmp_path: Path) -> None:
    root = tmp_path / "session"
    store = JsonlHistoryStore(root, local_writes=True)
    tip = _append_message(store, "user", "原始输入")
    store.append_annotation({"kind": "run_preparation", "run_id": "pending-run", "client_request_id": "request-one", "code": "sandbox_capacity_unavailable"})
    reloaded = JsonlHistoryStore(root, local_writes=True)
    assert reloaded.active_branch == tip
    assert any(entry.get("kind") == "run_preparation" for entry in reloaded.annotations())
    assert all(entry.get("kind") != "run_preparation" for entry in reloaded.entries())
