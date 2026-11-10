"""Config reads must not materialize long session histories."""

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from blade_agent.host.runner_reads import runner_read_scope
from blade_agent.host.sessions.history import JsonlHistoryStore, read_session_header
from blade_agent.host.sessions.manager import SessionConfig, SessionManager


def _history(manager, header):
    path = manager.history_dir("session") / "session.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"kind": "session_header", **header}) + "\n")
    return path


@pytest.mark.parametrize(
    "index_model,header_model,default,expected",
    [
        ("selected", "original", "default", "selected"),
        (None, "original", "default", "original"),
        (None, "", "default", "default"),
        (None, None, "", None),
    ],
    ids=["index", "header", "default", "unset"],
)
def test_config_never_loads_history(
    tmp_path, monkeypatch, index_model, header_model, default, expected
):
    manager = SessionManager(tmp_path, default_model=default)
    manager.index.create("session", "config", model=index_model)
    path = _history(manager, {"model": header_model, "enable_thinking": False})
    # Reading past the header would decode invalid UTF-8, even without load().
    with path.open("ab") as output:
        output.write(b"\xff" * 100_000)

    def forbidden(*args, **kwargs):
        pytest.fail("config attempted a full history load")

    monkeypatch.setattr(manager, "history_store", forbidden)
    monkeypatch.setattr(JsonlHistoryStore, "load", forbidden)
    assert manager.get_session_config("session") == SessionConfig(expected, False)
    assert not manager._history_cache


@pytest.mark.parametrize(
    "override,expected",
    [
        ({}, True),
        ({"enable_thinking": False}, False),
        ({"enable_thinking": None}, None),
        ({"enable_thinking": "false"}, None),
    ],
)
def test_thinking_configuration_overrides_header(tmp_path, override, expected):
    manager = SessionManager(tmp_path)
    _history(manager, {"enable_thinking": True})
    config = manager.resource_meta_dir("session") / "session-configuration.json"
    config.parent.mkdir(parents=True)
    config.write_text(json.dumps(override))
    assert manager.get_session_config("session").enable_thinking is expected


@pytest.mark.parametrize(
    "payload", [None, b"", b"\n{broken}\n", b'{"kind":"message","text":"\xe4\xb8']
)
def test_missing_or_incomplete_history(tmp_path, payload):
    manager = SessionManager(tmp_path, default_model="default")
    if payload is not None:
        path = manager.history_dir("session") / "session.jsonl"
        path.parent.mkdir(parents=True)
        path.write_bytes(payload)
    assert manager.get_session_config("session") == SessionConfig("default", None)


def test_header_scan_uses_lf_and_first_valid_header(tmp_path):
    path = tmp_path / "session.jsonl"
    header = {"kind": "session_header", "model": "text\u0085separator"}
    path.write_text(
        '\n{broken}\n{"kind":"message"}\n'
        + json.dumps(header, ensure_ascii=False)
        + '\n{"kind":"session_header","model":"later"}\n'
    )
    assert read_session_header(path) == header


def test_header_without_newline_and_invalid_utf8_before_header(tmp_path):
    path = tmp_path / "session.jsonl"
    path.write_bytes(b'{"kind":"session_header","model":"complete"}')
    assert read_session_header(path)["model"] == "complete"
    path.write_bytes(b'\xff\n{"kind":"session_header"}\n')
    with pytest.raises(UnicodeDecodeError):
        read_session_header(path)


def test_config_snapshot_is_shared_by_parallel_loaders_and_refreshed(
    tmp_path, monkeypatch
):
    import blade_agent.host.sessions.manager as module

    manager = SessionManager(tmp_path)
    path = _history(manager, {"model": "original"})
    original = module.read_session_header
    calls = []

    def read(path):
        calls.append(path)
        return original(path)

    monkeypatch.setattr(module, "read_session_header", read)

    async def parallel_reads():
        with runner_read_scope():
            results = await asyncio.gather(
                *(
                    asyncio.to_thread(manager.get_session_config, "session")
                    for _ in range(4)
                )
            )
            path.write_text('{"kind":"session_header","model":"updated"}\n')
            assert manager.get_session_config("session") is results[0]
            assert all(result.model == "original" for result in results)
        with runner_read_scope():
            assert manager.get_session_config("session").model == "updated"

    asyncio.run(parallel_reads())
    assert len(calls) == 2


def test_header_reader_does_not_wait_for_writer_and_follows_replacement(tmp_path):
    from blade_agent.host.sessions.history import _get_path_lock

    manager = SessionManager(tmp_path)
    path = _history(manager, {"model": "original"})
    # A blocked read would fail the timeout; release the lock before executor exit.
    with ThreadPoolExecutor(max_workers=1) as pool:
        with _get_path_lock(path):
            result = pool.submit(manager.get_session_config, "session").result(
                timeout=3
            )
    assert result.model == "original"
    replacement = path.with_suffix(".tmp")
    replacement.write_text('{"kind":"session_header","model":"replacement"}\n')
    replacement.replace(path)
    assert manager.get_session_config("session").model == "replacement"
    assert not manager._history_cache


@pytest.mark.parametrize("change", ["append", "replace"])
def test_header_read_keeps_open_file_snapshot(tmp_path, monkeypatch, change):
    path = tmp_path / "session.jsonl"
    path.write_bytes(b'{"kind":"message"}\n')
    replacement = path.with_suffix(".tmp")
    replacement.write_bytes(b'{"kind":"session_header","model":"new"}\n')
    original_open = Path.open

    class ChangingReader:
        def __enter__(self):
            self.handle = original_open(path, "rb")
            return self

        def __exit__(self, *args):
            self.handle.close()

        def fileno(self):
            return self.handle.fileno()

        def readline(self, limit):
            if change == "append":
                with original_open(path, "ab") as output:
                    output.write(replacement.read_bytes())
            else:
                replacement.replace(path)
            return self.handle.readline(limit)

    def open_file(target, *args, **kwargs):
        return (
            ChangingReader()
            if target == path
            else original_open(target, *args, **kwargs)
        )

    with monkeypatch.context() as patch:
        patch.setattr(Path, "open", open_file)
        assert read_session_header(path) is None
    assert read_session_header(path)["model"] == "new"
