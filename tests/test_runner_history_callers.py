"""S1 write port, read purity, and same-holder cleanup contracts."""
from __future__ import annotations

import asyncio
import io
import zipfile
import importlib.util
import json
from pathlib import Path
import threading

import pytest

from blade_agent.host.sessions.history import JsonlHistoryStore
from blade_agent.host.sessions.history_writes import (
    HistoryWriteRejected,
    capture_pending_history_records,
)
from blade_agent.host.sessions.image_migration import try_history_guard
from blade_agent.host.sessions.manager import SessionManager
from blade_agent.host.sessions.payload_log_store import PayloadLogStore


def _seed(tmp_path: Path) -> Path:
    path = tmp_path / "s" / ".blade/history/session.jsonl"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"kind": "message", "id": "before", "message": {
        "role": "user", "content": "hello",
    }}) + "\n")
    return path


def test_remote_write_requires_durable_receipt(tmp_path):
    path = _seed(tmp_path)
    original = path.read_bytes()
    calls = []

    def write(sid, operation, payload):
        calls.append((sid, operation, payload))
        return {"record": {}}

    store = JsonlHistoryStore(tmp_path / "s", session_id="s", history_writer=write)
    with pytest.raises(HistoryWriteRejected, match="not been persisted"):
        store.append({"kind": "message", "message": {"role": "user", "content": "new"}})
    assert store.active_branch == "before"
    assert path.read_bytes() == original
    assert calls[0][0:2] == ("s", "write")
    assert calls[0][2]["write"]["branch_tip"] == "before"
    assert calls[0][2]["command_id"]


def test_remote_append_applies_only_returned_record_and_annotation_is_detached(tmp_path):
    _seed(tmp_path)
    calls = []

    def write(sid, operation, payload):
        calls.append(payload)
        return {"record": {**payload["write"]["record"], "id": "durable", "log_seq": 77}}

    store = JsonlHistoryStore(tmp_path / "s", history_writer=write)
    assert store.append({"kind": "message", "message": {"role": "assistant", "content": "ok"}}) == "durable"
    assert store.entries()[-1]["log_seq"] == 77
    store.append_annotation({"kind": "console_selection", "data": {"model": "x"}})
    assert "branch_tip" not in calls[-1]["write"]
    assert store.active_branch == "durable"


def test_rejected_checkout_keeps_original_branch(tmp_path):
    _seed(tmp_path)
    store = JsonlHistoryStore(tmp_path / "s", history_writer=lambda *_: {
        "record": {"kind": "history_write_result", "status": "stale_target"},
    })
    with pytest.raises(HistoryWriteRejected, match="stale_target"):
        store.checkout("before", "before")
    assert store.active_branch == "before"


def test_guard_is_nonblocking_and_readers_do_not_take_it(tmp_path):
    path = _seed(tmp_path)
    original = path.read_bytes()
    with try_history_guard(path) as first:
        assert first
        with try_history_guard(path) as second:
            assert second is False
        assert JsonlHistoryStore(tmp_path / "s").active_branch == "before"
        assert path.read_bytes() == original
    with try_history_guard(path) as third:
        assert third


@pytest.mark.parametrize(
    ("text", "byte_count"),
    [("中文", 1), ("中文", 2), ("😀", 1), ("😀", 2), ("😀", 3)],
    ids=["chinese-1", "chinese-2", "emoji-1", "emoji-2", "emoji-3"],
)
def test_reader_ignores_incomplete_utf8_append_until_complete(tmp_path, text, byte_count):
    path = _seed(tmp_path)
    entry = {"kind": "message", "id": "after", "parent_id": "before", "message": {
        "role": "assistant", "content": text,
    }}
    appended = (json.dumps(entry, ensure_ascii=False) + "\n").encode("utf-8")
    split_at = appended.index(text.encode("utf-8")) + byte_count

    with try_history_guard(path) as acquired:
        assert acquired
        with path.open("ab") as writer:
            writer.write(appended[:split_at])
        partial = path.read_bytes()

        store = JsonlHistoryStore(tmp_path / "s")
        assert store.active_branch == "before"
        assert [entry["id"] for entry in store.entries()] == ["before"]
        assert path.read_bytes() == partial

        with path.open("ab") as writer:
            writer.write(appended[split_at:])
        complete = path.read_bytes()
        assert store.load()
        assert store.active_branch == "after"
        assert store.entries()[-1]["message"]["content"] == text
        assert path.read_bytes() == complete


def test_reader_keeps_complete_utf8_json_without_final_newline(tmp_path):
    path = _seed(tmp_path)
    entry = {"kind": "message", "id": "after", "parent_id": "before", "message": {
        "role": "assistant", "content": "中文😀",
    }}
    with path.open("ab") as writer:
        writer.write(json.dumps(entry, ensure_ascii=False).encode("utf-8"))
    original = path.read_bytes()

    store = JsonlHistoryStore(tmp_path / "s")
    assert store.active_branch == "after"
    assert store.entries()[-1]["message"]["content"] == "中文😀"
    assert path.read_bytes() == original


@pytest.mark.parametrize("separator", ["\u0085", "\u2028", "\u2029"])
@pytest.mark.parametrize("line_ending", ["\n", "\r\n", ""])
def test_reader_keeps_unicode_separators_inside_json_strings(tmp_path, separator, line_ending):
    path = _seed(tmp_path)
    content = f"技能{separator}推荐"
    entry = {"kind": "context", "id": "ctx:after", "parent_id": "before",
             "message": {"role": "user", "content": content}}
    with path.open("ab") as writer:
        writer.write((json.dumps(entry, ensure_ascii=False) + line_ending).encode("utf-8"))
    original = path.read_bytes()

    store = JsonlHistoryStore(tmp_path / "s")
    assert store.active_branch == "ctx:after"
    assert store.branches == ["ctx:after"]
    assert [item["id"] for item in store.entries()] == ["before", "ctx:after"]
    assert store.entries()[-1]["message"]["content"] == content
    assert path.read_bytes() == original


@pytest.mark.parametrize(
    "corruption", [b"\xe4\n", b"\xff", b"\xff\n\xe4"],
    ids=["incomplete-character-in-complete-line", "invalid-tail-byte", "invalid-before-tail"],
)
def test_reader_still_rejects_corrupt_utf8(tmp_path, corruption):
    path = _seed(tmp_path)
    with path.open("ab") as writer:
        writer.write(corruption)
    original = path.read_bytes()

    with pytest.raises(UnicodeDecodeError):
        JsonlHistoryStore(tmp_path / "s")
    assert path.read_bytes() == original


def test_guard_rejects_symlink_directory_and_lock(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    link = tmp_path / "link"
    link.symlink_to(outside, target_is_directory=True)
    with pytest.raises(OSError):
        with try_history_guard(link / "session.jsonl"):
            pytest.fail("symlink accepted")
    path = _seed(tmp_path)
    (path.parent / ".session.jsonl.lock").symlink_to(outside / "lock")
    with pytest.raises(OSError):
        with try_history_guard(path):
            pytest.fail("symlink lock accepted")


def test_manager_import_is_one_operation_and_invalidates_even_on_error(tmp_path):
    manager = SessionManager(tmp_path)
    manager.blade_meta_dir("s").mkdir(parents=True)
    calls = []

    def write(sid, operation, payload):
        calls.append((sid, operation, payload))
        with zipfile.ZipFile(manager.blade_meta_dir(sid) / payload["archive"]) as archive:
            assert archive.read("session.jsonl") == b"root"
            assert archive.read("subagents/agent-a.jsonl") == b"child"
            assert archive.read("media/x") == b"asset"
        raise OSError("failed import")

    manager.set_history_writer(write)
    manager._history_cache["s"] = (None, "", "", 0)
    with pytest.raises(OSError):
        manager.import_history("s", io.BytesIO(b"root"), children={"agent-a.jsonl": io.BytesIO(b"child")}, assets={"media/x": io.BytesIO(b"asset")})
    assert "s" not in manager._history_cache
    assert len(calls) == 1
    sid, operation, payload = calls[0]
    assert (sid, operation) == ("s", "import")
    assert list(payload) == ["archive"]
    assert not list(manager.blade_meta_dir("s").glob(".history-import-*"))


@pytest.mark.asyncio
async def test_smart_bid_filter_is_pending_and_does_not_rewrite(tmp_path):
    module_path = Path(__file__).parents[1] / "host/src/blade_agent/host/solutions/builtin/smart_bid/skills/bid_generate/paths_io.py"
    spec = importlib.util.spec_from_file_location("smart_bid_paths_s1", module_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    path = _seed(tmp_path)
    record = {"id": "image", "kind": "message", "loop_name": "agent:child", "message": {
        "role": "tool", "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}],
    }}
    path.write_text(json.dumps(record) + "\n")
    original = path.read_bytes()
    with capture_pending_history_records(history_path=path) as records:
        count = await asyncio.to_thread(module._request_child_image_filter, tmp_path / "s/workspace")
    assert count == 1
    assert records == [{"kind": "model_image_filter", "entry_ids": ["image"]}]
    assert path.read_bytes() == original
    with pytest.raises(RuntimeError, match="owning runner"):
        module._request_child_image_filter(tmp_path / "s/workspace")


@pytest.mark.asyncio
async def test_bridge_timing_write_does_not_block_event_loop():
    from blade_agent.server.bridge import SocketBridge

    owner_thread = threading.get_ident()
    entered = threading.Event()
    release = threading.Event()

    def persist(*_args):
        assert threading.get_ident() != owner_thread
        entered.set()
        assert release.wait(timeout=2)

    class SocketServer:
        pass

    bridge = SocketBridge(SocketServer(), "s", persist_turn_timing=persist)
    bridge._turn_ids_by_loop["root"] = "turn"
    bridge._terminal_turn_ids.add("turn")
    bridge._first_token_delivery_by_turn["turn"] = 1.0
    bridge._persist_ready_turn_timing("root")
    try:
        assert await asyncio.to_thread(entered.wait, 2)
        assert "turn" not in bridge._persisted_turn_timing
    finally:
        release.set()
    await asyncio.gather(*bridge._timing_tasks)
    assert "turn" in bridge._persisted_turn_timing


def test_unbound_store_is_read_only_and_does_not_create_media(tmp_path):
    store = JsonlHistoryStore(tmp_path / "s")
    assert not (tmp_path / "s").exists()
    with pytest.raises(RuntimeError, match="read-only"):
        store.append({"kind": "message", "message": {"role": "user", "content": "hello"}})
    assert not (tmp_path / "s").exists()


def test_unbound_manager_never_deletes_session_files(tmp_path):
    path = _seed(tmp_path)
    manager = SessionManager(tmp_path)
    with pytest.raises(RuntimeError, match="R2"):
        manager.delete_session("s")
    with pytest.raises(RuntimeError, match="R2"):
        manager.purge_session_files("s", tmp_path / "runtime")
    assert path.is_file()


def test_runner_controls_do_not_advance_python_branch(tmp_path):
    path = _seed(tmp_path)
    with path.open("a") as handle:
        for kind in ("run_start", "step_start", "step_end", "loop_started", "loop_ended", "run_end", "run_rejected", "truncate"):
            handle.write(json.dumps({"kind": kind, "id": kind}) + "\n")
    store = JsonlHistoryStore(tmp_path / "s")
    assert store.active_branch == "before"
    assert [entry["id"] for entry in store.entries()] == ["before"]


@pytest.mark.asyncio
async def test_replay_writes_await_receipts_in_order_off_event_loop(monkeypatch):
    from types import SimpleNamespace

    from blade_agent.host.orchestrator import replay
    from blade_agent.host.tool_host.registry import ToolRegistry

    owner_thread = threading.get_ident()
    records = []
    events = []
    statuses = []
    history_reads = []

    def append(entry):
        assert threading.get_ident() != owner_thread
        records.append(dict(entry))
        return f"persisted-{len(records)}"

    def update_status(sid, status):
        assert threading.get_ident() != owner_thread
        statuses.append(status)

    def history_store(sid):
        assert threading.get_ident() != owner_thread
        history_reads.append(sid)
        return SimpleNamespace(append=append, annotations=lambda: [])

    def merge(sid, change):
        assert threading.get_ident() != owner_thread
        return change({"speed": 3})

    source = replay.ReplaySlice(
        source_user_entry={"id": "user", "kind": "message", "message": {"role": "user", "content": "source"}},
        following_entries=[
            {"kind": "message", "message": {"role": "assistant", "content": "answer"}},
            {"kind": "message", "message": {"role": "tool", "content": "result"}},
            {"kind": "mode_change", "data": {"from": "planning", "to": "executing"}},
            {"kind": "ask_user_answer", "data": {"tool_call_id": "ask", "answer": "yes"}},
        ],
        next_source_entry_id=None,
    )

    def get_slice(*_args):
        assert threading.get_ident() != owner_thread
        return source

    async def no_tool(**_kwargs):
        return None

    monkeypatch.setattr(replay, "get_next_replay_slice", get_slice)
    monkeypatch.setattr(replay, "_replay_assistant_message", no_tool)
    monkeypatch.setattr(replay, "_execute_recorded_tools", no_tool)
    manager = SimpleNamespace(
        history_store=history_store,
        index=SimpleNamespace(update_status=update_status),
        merge_replay_state=merge,
    )
    result = await replay.run_replay_slice(
        session_manager=manager, tool_registry=ToolRegistry(), session_id="s",
        user_message="current", replay_state={"source_session_id": "source", "mode": "planning", "speed": 5},
        event_handler=SimpleNamespace(on_event=events.append),
    )
    assert [entry["kind"] for entry in records] == ["message", "message", "message", "mode_change", "ask_user_answer"]
    assert records[0]["message"]["content"] == "current"
    assert [status.value for status in statuses] == ["running", "completed"]
    assert result["status"] == "autonomous"
    assert result["speed"] == 3
    assert history_reads == ["s", "source"]
    answer = next(event for event in events if event.type == "loop:ask_user_answer")
    assert answer.payload["entry_id"] == "persisted-5"


def test_reset_delegates_header_and_authoritative_skills_path(tmp_path):
    from tests._helpers.replay import bind_offline_history

    manager = SessionManager(tmp_path)
    bind_offline_history(manager)
    manager.create_session("s", "intent", model="model", enable_thinking=False)
    calls = []
    manager.set_history_writer(lambda *args: calls.append(args) or {"record": {"kind": "truncate"}})
    manager.reset_history("s", clear_skills=True)
    assert len(calls) == 1
    sid, operation, payload = calls[0]
    assert (sid, operation) == ("s", "reset")
    assert payload["header"]["kind"] == "session_header"
    assert payload["header"]["enable_thinking"] is False
    assert payload["header"]["model"] == "model"
    assert payload["clear_skills"] is True
    assert payload["skills_path"] == str(manager.sandbox_skill_root("s"))


def test_delete_delegates_cas_conditions_without_local_file_cleanup(tmp_path):
    path = _seed(tmp_path)
    manager = SessionManager(tmp_path)
    calls = []
    manager.set_history_writer(lambda *args: calls.append(args) or {"deleted": True})
    assert manager.delete_session("s", expected_chat_group_id="group")
    assert calls == [("s", "delete", {"expected_chat_group_id": "group"})]
    assert path.is_file(), "The remote lock owner, not Python, must perform cleanup"


@pytest.mark.asyncio
async def test_replay_cancel_drains_inflight_write_before_owner_returns():
    from blade_agent.host.orchestrator.replay import _complete_replay_write

    entered = threading.Event()
    release = threading.Event()
    persisted = threading.Event()

    def write():
        entered.set()
        assert release.wait(timeout=2)
        persisted.set()

    task = asyncio.create_task(_complete_replay_write(write))
    assert await asyncio.to_thread(entered.wait, 2)
    task.cancel()
    await asyncio.sleep(0)
    assert not task.done()
    task.cancel()
    await asyncio.sleep(0)
    assert not task.done()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert persisted.is_set()


def test_offline_fixture_delete_uses_one_owner_and_preserves_lock(tmp_path, monkeypatch):
    from blade_agent.host.engine import Engine
    from tests._helpers.history import bind_offline_history

    manager = SessionManager(tmp_path / "workspace")
    owner = Engine.__new__(Engine)
    owner._session_manager = manager
    bind_offline_history(manager, maintenance_owner=owner)
    manager.create_session("s", "fixture", user_id="u")
    path = manager.history_dir("s") / "session.jsonl"
    sidecar = path.parent / ".session.jsonl.lock"
    inode = sidecar.stat().st_ino
    original_purge = owner._purge_deleted_session_files
    calls = []

    def purge(sid, runtime_state):
        with try_history_guard(path) as acquired:
            assert not acquired
        calls.append(sid)
        original_purge(sid, runtime_state)

    monkeypatch.setattr(owner, "_purge_deleted_session_files", purge)
    assert manager.delete_session("s")
    assert manager.index.get("s") is None
    assert calls == ["s"] and not path.exists()
    assert sidecar.stat().st_ino == inode
    assert not manager.delete_session("s")
    assert calls == ["s"]


def test_offline_fixture_stale_delete_never_purges(tmp_path, monkeypatch):
    from blade_agent.host.engine import Engine
    from tests._helpers.history import bind_offline_history

    manager = SessionManager(tmp_path / "workspace")
    owner = Engine.__new__(Engine)
    owner._session_manager = manager
    bind_offline_history(manager, maintenance_owner=owner)
    manager.create_session("s", "fixture", user_id="u")
    path = manager.history_dir("s") / "session.jsonl"
    before = path.read_bytes()
    calls = []
    monkeypatch.setattr(owner, "_purge_deleted_session_files", lambda *args: calls.append(args))
    with pytest.raises(ValueError, match="刷新"):
        manager.delete_session("s", expected_chat_group_id="wrong-group")
    assert not calls and manager.index.get("s") is not None
    assert path.read_bytes() == before


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["run_start", "step_start"])
async def test_offline_maintenance_never_turns_active_facts_into_idle(tmp_path, monkeypatch, kind):
    from types import SimpleNamespace
    from blade_agent.host.engine import Engine
    from tests._helpers.app_runtime import bind_offline_maintenance_port
    from tests._helpers.history import bind_offline_history

    manager = SessionManager(tmp_path / "workspace")
    bind_offline_history(manager)
    manager.create_session("s", "fixture", user_id="u")
    manager.history_store("s").append({"kind": kind, "run_id": "run", "turn_id": "turn", "step_index": 0})
    owner = Engine.__new__(Engine)
    owner._session_manager = manager
    owner._runner = SimpleNamespace(state=None, maintain_session=None, submit=None, answer=None)
    owner._payload_log_store = PayloadLogStore(tmp_path / "payloads.db")
    bind_offline_maintenance_port(owner, monkeypatch)
    with pytest.raises(AssertionError, match="active runner facts"):
        await owner.runner.state("s")


@pytest.mark.asyncio
async def test_offline_maintenance_explicitly_rejects_execution(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from blade_agent.host.engine import Engine
    from tests._helpers.app_runtime import bind_offline_maintenance_port

    owner = Engine.__new__(Engine)
    owner._session_manager = SessionManager(tmp_path / "workspace")
    owner._runner = SimpleNamespace(state=None, maintain_session=None, submit=None, answer=None)
    owner._payload_log_store = PayloadLogStore(tmp_path / "payloads.db")
    bind_offline_maintenance_port(owner, monkeypatch)
    for operation in (owner.runner.submit, owner.runner.answer):
        with pytest.raises(AssertionError, match="does not execute"):
            await operation(None)
