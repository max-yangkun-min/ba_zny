"""Prepare reads selected bodies and agrees with the canonical history fold."""

import hashlib
import io
import json
import os
import zipfile
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from blade_agent.host.prompting.context_projector import ContextProjector
from blade_agent.host.sessions.context import ContextBuilder
from blade_agent.host.sessions.frozen_fields import resolve_frozen_run_spec
from blade_agent.host.sessions.history import JsonlHistoryStore
from blade_agent.host.sessions.prepare_metadata import record_metadata
from blade_agent.host.sessions.manager import SessionManager
from blade_agent.host.sessions.prepare_history import PrepareHistoryStore
from blade_agent.host.sessions import prepare_history as prepare_module
from blade_agent.host.runner_reads import runner_read_scope
from blade_agent.server.routes.internal_runner import _branch_run_spec
from blade_agent.server.routes import internal_runner
from blade_agent.server.routes._session_import_export import _prepare_session_export, _iter_session_export_zip


def _write(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows))


def _context(id, parent, value, *, name="identity", action="published"):
    return {
        "kind": "context", "id": id, "parent_id": parent,
        "source": {"kind": "agent-identity", "form": "diff", "key": name, "data": {"extra": value}},
        "message": {"role": "user", "content": f"delta {value}"},
        "data": {"contribution_name": name, "full_content": value, "action": action,
                 "revision": id, "order": 3, "update_format": "diff"},
    }


@pytest.mark.parametrize("payload", [
    b'{"kind":"message","id":"new","message":{"role":"user","content":"\xff"}}',
    b'{"kind":"run_start","run_id":"new","run_spec":{"tools":"\xff"}}',
], ids=["user", "run-tools"])
@pytest.mark.parametrize("ending", [b"\n", b""], ids=["committed", "no-lf"])
def test_prepare_rejects_invalid_utf8_like_full_store(tmp_path, payload, ending):
    path = tmp_path / "session.jsonl"
    _write(path, [{"kind": "message", "id": "old", "message": {"role": "user", "content": "old"}}])
    with path.open("ab") as stream:
        stream.write(payload + ending)
    for store_type in (JsonlHistoryStore, PrepareHistoryStore):
        with pytest.raises(UnicodeDecodeError):
            store_type(tmp_path, history_dir=tmp_path)


@pytest.mark.parametrize("tail", [
    b'{not-json}\n',
    b'{"kind":"message","message":{"role":"user","content":"\xe4\xb8',
], ids=["bad-json", "unfinished-utf8"])
def test_prepare_preserves_json_skip_and_unfinished_utf8_tail(tmp_path, tail):
    path = tmp_path / "session.jsonl"
    _write(path, [{"kind": "message", "id": "old", "message": {"role": "user", "content": "old"}}])
    with path.open("ab") as stream:
        stream.write(tail)
    full = JsonlHistoryStore(tmp_path, history_dir=tmp_path)
    projected = PrepareHistoryStore(tmp_path, history_dir=tmp_path)
    assert [entry["id"] for entry in projected.raw_entries()] == [
        entry["id"] for entry in full.raw_entries()
    ] == ["old"]
    projected.validate_prefix()
    assert projected.last_user(None)["content"] == "old"


def test_prepare_projects_metadata_when_skipped_tools_exceed_parser_depth(tmp_path):
    path = tmp_path / "session.jsonl"
    _write(path, [{"kind": "run_start", "run_id": "old", "run_spec": {"model": "old"}}])
    with path.open("ab") as stream:
        stream.write(b'{"kind":"run_start","run_id":"new","run_spec":{"tools":'
                     + b"[" * 250 + b"0" + b"]" * 250 + b'}}\n')
    full = JsonlHistoryStore(tmp_path, history_dir=tmp_path)
    assert [entry["run_id"] for entry in full.raw_entries()] == ["old", "new"]

    projected = PrepareHistoryStore(tmp_path, history_dir=tmp_path)
    assert [entry["run_id"] for entry in projected.raw_entries()] == ["old", "new"]
    assert "tools" not in projected.raw_entries()[-1]["run_spec"]


@pytest.mark.parametrize("status", ["completed", "failed", "interrupted"])
def test_prepare_prior_matches_raw_and_canonical_visible_with_cut_suffix(tmp_path, status):
    path = tmp_path / "session.jsonl"
    rows = [
        {"kind": "message", "id": "user", "message": {"role": "user", "content": "original"}},
        _context("old", "user", "cut baseline"),
        {"kind": "message", "id": "answer", "parent_id": "old", "message": {"role": "assistant", "content": "answer"}},
        {"kind": "compaction", "id": "compact", "parent_id": "answer",
         "data": {"status": status, "summary_range": {"start_entry_id": "user", "end_entry_id": "answer"}},
         "message": {"role": "user", "content": "summary"}},
        _context("new", "compact", "raw latest"),
        _context("removed", "new", "deleted", name="removed", action="removed"),
        _context("asset", "removed", "asset", name="topic-asset-references"),
        {"kind": "message", "id": "null", "parent_id": "asset", "message": None},
        {"kind": "message", "id": "list", "parent_id": "null", "message": []},
        {"kind": "message", "id": "text", "parent_id": "list", "message": "legacy"},
        {"kind": "message", "id": "missing", "parent_id": "text"},
    ]
    _write(path, rows)
    full = JsonlHistoryStore(tmp_path, history_dir=tmp_path)
    projected = PrepareHistoryStore(tmp_path, history_dir=tmp_path)
    expected = ContextProjector().prior_state(context_builder=ContextBuilder(full), branch_tip=None).values
    assert projected.prior_values(None).values == expected
    assert projected.last_user(None)["content"] == "original"
    child = projected.prior_values(None, frozenset({"identity", "topic-asset-references"}))
    assert child.values == {name: expected[name] for name in ("identity", "topic-asset-references")}
    # No current or old Context body survives in the directory.
    assert all(row.get("data", {}).get("full_content") in (None, "") for row in projected.raw_entries())


def test_prepare_selects_run_before_decoding_continuation_and_skips_large_fields(tmp_path, monkeypatch):
    path = tmp_path / "session.jsonl"
    tools = [{"name": "tool", "schema": "unused" * 10000}]
    rows = [
        {"kind": "message", "id": "root", "message": {"role": "user", "content": "task"}},
        {"kind": "run_start", "run_id": "r", "run_spec": {"branch_tip": "root", "model": "chosen", "tools": tools}},
        {"kind": "step_start", "run_id": "r", "branch_tip": "root"},
        {"kind": "message", "id": "chosen", "parent_id": "root", "message": {"role": "assistant", "content": "chosen"}},
        {"kind": "run_end", "run_id": "r"},
        {"kind": "run_start", "run_id": "sibling", "run_spec": {"branch_tip": "root", "model": "wrong", "tools": tools}},
        {"kind": "message", "id": "sibling", "parent_id": "root", "message": {"role": "assistant", "content": "sibling"}},
    ]
    _write(path, rows)
    real_loads = json.loads
    decoded = []

    def loads(raw, *args, **kwargs):
        decoded.append(len(raw))
        assert b"unused" not in (raw.encode() if isinstance(raw, str) else raw)
        return real_loads(raw, *args, **kwargs)

    monkeypatch.setattr(json, "loads", loads)
    store = PrepareHistoryStore(tmp_path, history_dir=tmp_path)
    spec = _branch_run_spec(store.raw_entries(), "chosen", store.branch_records(branch_tip="chosen"))
    assert store.continuation(spec, {"model"}) == {"model": "chosen"}
    assert not decoded


@pytest.mark.parametrize("mutation", ["append", "same-stat-rewrite", "replace", "truncate"])
def test_prepare_versions_reject_change_and_refresh_without_stale_offsets(tmp_path, mutation):
    manager = SessionManager(tmp_path)
    path = manager.history_dir("s1") / "session.jsonl"
    _write(path, [{"kind": "message", "id": "before", "message": {"role": "user", "content": "before"}}])
    old = manager.prepare_history_store("s1")
    original_stat = path.stat()
    if mutation == "append":
        with path.open("a") as stream:
            stream.write(json.dumps({"kind": "message", "id": "after", "parent_id": "before", "message": {"role": "user", "content": "after"}}) + "\n")
    elif mutation == "same-stat-rewrite":
        path.write_bytes(path.read_bytes().replace(b"before", b"after!"))
        os.utime(path, ns=(original_stat.st_atime_ns, original_stat.st_mtime_ns))
    elif mutation == "replace":
        replacement = path.with_suffix(".replacement")
        replacement.write_bytes(path.read_bytes().replace(b"before", b"after!"))
        replacement.replace(path)
    else:
        path.write_bytes(b"")
    with pytest.raises(RuntimeError, match="history changed"):
        old.validate()
    fresh = manager.prepare_history_store("s1")
    assert fresh.fingerprint != old.fingerprint
    expected = JsonlHistoryStore(manager.session_root("s1"), history_dir=path.parent)
    assert fresh.active_branch == expected.active_branch
    assert fresh.last_user(None) == next((row["message"] for row in reversed(expected.entries()) if row.get("message", {}).get("role") == "user"), None)


def test_projection_validates_skipped_json_and_preserves_presence():
    raw = '{"kind":"context","data":{"full_content":{"nested":[1,true,null,"中\\\\\\\""]},"action":"published"}}'.encode()
    assert record_metadata(raw)["data"] == {"full_content": "", "action": "published"}
    assert record_metadata(b'{"kind":"context","data":{}}')["data"] == {}
    assert record_metadata(b'{"kind":"context","data":{"full_content":null}}')["data"]["full_content"] is None
    for malformed in (b'{"tools":[1,]}', b'{"tools":{"x" 1}}', b'{"tools":1oops}', b'{"tools":"bad\\q"}'):
        with pytest.raises(ValueError):
            record_metadata(malformed)


def test_export_pins_prefix_and_closes_refs_added_after_enumeration(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    meta = tmp_path / "metadata"
    history = meta / "history"
    _write(history / "session.jsonl", [{"kind": "session_header"}])
    (history / "run-spec-fields").mkdir()
    (history / "run-spec-fields" / ".image-inflight.tmp").write_bytes(b"partial")
    files, sources = _prepare_session_export(workspace, "s1", session_metadata_root=meta)
    data = b'"frozen prompt"'
    digest = hashlib.sha256(data).hexdigest()
    (history / "run-spec-fields" / (digest + ".json")).write_bytes(data)
    provider = b'{"model":"frozen"}'
    provider_digest = hashlib.sha256(provider).hexdigest()
    (history / "run-spec-fields" / (provider_digest + ".json")).write_bytes(provider)
    record = {"kind": "run_start", "run_spec": {"model": "frozen"},
              "run_spec_fields": {"version": 1, "fields": {"system_prompt": digest, "provider": provider_digest}}}
    with (history / "session.jsonl").open("a") as stream:
        stream.write(json.dumps(record) + "\n")
    iterator = _iter_session_export_zip("s1", {}, files, sources)
    # Another run appears only after the export snapshot has been fixed.
    with (history / "session.jsonl").open("a") as stream:
        stream.write('{"kind":"run_start","run_spec":{"model":"later"}}\n')
    archive = zipfile.ZipFile(io.BytesIO(b"".join(iterator)))
    assert not any(".image-inflight.tmp" in name for name in archive.namelist())
    archived = archive.read("s1/.blade/history/session.jsonl")
    assert b"later" not in archived
    assert archive.read("s1/.blade/history/run-spec-fields/" + digest + ".json") == data
    assert archive.read("s1/.blade/history/run-spec-fields/" + provider_digest + ".json") == provider
    assert resolve_frozen_run_spec(history, json.loads(archived.splitlines()[-1])) == {
        "model": "frozen", "system_prompt": "frozen prompt", "provider": {"model": "frozen"},
    }
    (history / "run-spec-fields" / (digest + ".json")).unlink()
    with pytest.raises(FileNotFoundError):
        _iter_session_export_zip("s1", {}, files, sources)


@pytest.mark.asyncio
async def test_prepare_rechecks_history_after_business_fetch(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path)
    path = manager.history_dir("s1") / "session.jsonl"
    _write(path, [{"kind": "message", "id": "user", "message": {"role": "user", "content": "task"}}])
    monkeypatch.setattr(internal_runner, "_owned_session", lambda *_: None)

    def credential(*_, **_kwargs):
        with path.open("a") as stream:
            stream.write('{"kind":"rewind_marker","target_id":"user"}\n')
        return {}

    monkeypatch.setattr(internal_runner, "_read_get_credential", credential)
    with pytest.raises(HTTPException) as caught:
        await internal_runner.prepare_run(
            internal_runner.PrepareLookup(session_id="s1", user_id="alice", section="credential"),
            engine=SimpleNamespace(session_manager=manager),
        )
    assert caught.value.status_code == 409
    assert caught.value.detail["code"] == "history_changed_during_preparation"


def test_child_prepare_allows_sibling_append_but_checks_the_frozen_prefix(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path)
    path = manager.history_dir("s1") / "session.jsonl"
    _write(path, [{"kind": "message", "id": "user", "message": {"role": "user", "content": "task"}}])
    initial_size = path.stat().st_size
    parse = prepare_module.record_metadata
    appended = False

    def parse_and_append(raw):
        nonlocal appended
        result = parse(raw)
        if not appended:
            appended = True
            with path.open("a") as stream:
                stream.write(json.dumps({
                    "kind": "message", "id": "sibling", "parent_id": "user",
                    "loop_name": "agent:other", "activate_branch": False,
                    "message": {"role": "assistant", "content": "parallel output"},
                }) + "\n")
        return result

    monkeypatch.setattr(prepare_module, "record_metadata", parse_and_append)
    with runner_read_scope():
        view = manager.prepare_history_store("s1", allow_append=True)
        assert view._loaded_offset == initial_size
        assert view.last_user(None)["content"] == "task"
        view.validate_prefix()
        with pytest.raises(RuntimeError):
            view.validate()
    updated = manager.prepare_history_store("s1", allow_append=True)
    assert updated._loaded_offset == path.stat().st_size > initial_size
    assert updated.active_branch == "user"
    path.write_bytes(path.read_bytes().replace(b"task", b"edit"))
    with pytest.raises(RuntimeError):
        view.validate_prefix()
