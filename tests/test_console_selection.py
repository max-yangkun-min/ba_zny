from types import SimpleNamespace
import json
import pytest
from blade_agent.host.sessions.history import JsonlHistoryStore
from blade_agent.host.sessions.console_selection import load_history_with_selection


@pytest.mark.parametrize(
    ("reasoning", "thinking", "expected"),
    [("high", True, "high"), (None, False, "off"), (None, None, "default")],
)
def test_selection_is_metadata_not_conversation(
    tmp_path, monkeypatch, reasoning, thinking, expected
):
    monkeypatch.setenv("BLADE_AGENT_HOST_ID", "node")
    store = JsonlHistoryStore(tmp_path, local_writes=True)
    manager = SimpleNamespace(history_store=lambda sid: store)
    assert (
        load_history_with_selection(manager, "s", "chosen", reasoning, thinking)
        is store
    )
    rows = [
        json.loads(line)
        for line in (tmp_path / ".blade/history/session.jsonl").read_text().splitlines()
    ]
    assert rows[-1]["kind"] == "console_selection"
    assert rows[-1]["data"] == {
        "node_id": "node",
        "model": "chosen",
        "reasoning_level": expected,
    }
    assert store.entries() == []


def test_selection_failure_does_not_break_history_load():
    def fail(_):
        raise OSError("disk unavailable")

    store = SimpleNamespace(append_annotation=fail, session_header=lambda: None)
    assert (
        load_history_with_selection(
            SimpleNamespace(history_store=lambda _: store), "s", None, None, None
        )
        is store
    )


@pytest.mark.parametrize(
    ("reasoning", "thinking", "expected"),
    [
        (None, None, "off"),
        (None, True, "default"),
        ("high", None, "high"),
    ],
)
def test_selection_reload_preserves_branch_and_inherits_thinking(
    tmp_path, reasoning, thinking, expected
):
    store = JsonlHistoryStore(tmp_path, local_writes=True)
    store.create_header(session_id="s", enable_thinking=False)
    user = store.append(
        {"kind": "message", "message": {"role": "user", "content": "hello"}}
    )
    reply = store.append(
        {"kind": "message", "message": {"role": "assistant", "content": "hi"}}
    )
    store = JsonlHistoryStore(tmp_path, local_writes=True)
    manager = SimpleNamespace(history_store=lambda _: store)
    load_history_with_selection(manager, "s", "chosen", reasoning, thinking)
    reloaded = JsonlHistoryStore(tmp_path, local_writes=True)
    assert reloaded.active_branch == reply
    assert reloaded.branches == [reply]
    assert [e["id"] for e in reloaded.entries()] == [user, reply]
    rows = [
        json.loads(line)
        for line in (tmp_path / ".blade/history/session.jsonl").read_text().splitlines()
    ]
    assert rows[-1]["data"]["reasoning_level"] == expected
    reloaded.append({"kind": "message", "message": {"role": "user", "content": "next"}})
    assert reloaded.entries()[-1]["parent_id"] == reply
