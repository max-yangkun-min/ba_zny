"""Appending parses only new JSON, without changing old snapshots or folded Context."""
import json

import pytest

from blade_agent.host.sessions import history as module
from blade_agent.host.sessions.history import JsonlHistoryStore
from blade_agent.host.sessions.context import ContextBuilder
from blade_agent.host.sessions.manager import SessionManager


def test_incremental_snapshot_parses_only_tail_and_preserves_idless_controls(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path)
    path = manager.history_dir('s1') / 'session.jsonl'
    path.parent.mkdir(parents=True)
    records = [{'kind': 'message', 'id': 'm1', 'message': {'role': 'user', 'content': 'first'}},
               {'kind': 'run_start', 'run_id': 'r1', 'run_spec': {'branch_tip': 'm1'}}]
    path.write_text(''.join(json.dumps(row) + '\n' for row in records))
    old = manager.history_store('s1')
    extra = {'kind': 'message', 'id': 'm2', 'parent_id': 'm1', 'message': {'role': 'user', 'content': 'next'}}
    with path.open('a') as stream:
        stream.write(json.dumps(extra) + '\n')
    original = module.json.loads
    parsed = []
    def loads(text, *args, **kwargs):
        parsed.append(text)
        return original(text, *args, **kwargs)
    monkeypatch.setattr(module.json, 'loads', loads)
    refreshed = manager.history_store('s1')
    assert len(parsed) == 1
    assert refreshed is not old
    assert old.active_branch == 'm1'
    assert refreshed.active_branch == 'm2'
    assert list(refreshed.raw_entries()) == [*records, extra]
    assert list(old.raw_entries()) == records


@pytest.mark.parametrize('change', ['rewrite-prefix', 'truncate', 'partial-utf8', 'no-newline'])
def test_incremental_refresh_matches_full_load(tmp_path, change):
    path = tmp_path / 'session.jsonl'
    first = json.dumps({'kind': 'message', 'id': 'm1', 'message': {'role': 'user', 'content': 'before'}}).encode()
    path.write_bytes(first + (b'' if change == 'no-newline' else b'\n'))
    old = JsonlHistoryStore(tmp_path, history_dir=tmp_path)
    if change == 'rewrite-prefix':
        path.write_bytes(first.replace(b'before', b'after!') + b'\n' + json.dumps({'kind': 'run_end'}).encode() + b'\n')
    elif change == 'truncate':
        path.write_bytes(b'')
    elif change == 'partial-utf8':
        with path.open('ab') as stream:
            stream.write(b'{"message":"\xe4')
        old = JsonlHistoryStore(tmp_path, history_dir=tmp_path, base_store=old)
        with path.open('ab') as stream:
            stream.write(b'\xb8\xad"}\n')
    else:
        with path.open('ab') as stream:
            stream.write(b'\n{"kind":"run_end"}\n')
    actual = JsonlHistoryStore(tmp_path, history_dir=tmp_path, base_store=old)
    expected = JsonlHistoryStore(tmp_path, history_dir=tmp_path)
    assert actual.raw_entries() == expected.raw_entries()
    assert actual.entries() == expected.entries()
    assert actual.content_digest == expected.content_digest


def test_context_projection_does_not_materialize_external_messages(tmp_path, monkeypatch):
    store = JsonlHistoryStore(tmp_path, local_writes=True)
    store.append({'kind': 'message', 'id': 'm1', 'message': {'role': 'user', 'content': '__FILE__:missing.txt'}})
    def forbidden(*_args, **_kwargs):
        raise AssertionError('Context state must not read message bodies')
    monkeypatch.setattr(store, '_maybe_internalize_message', forbidden)
    raw, visible = ContextBuilder(store).context_state_entries()
    assert raw and visible
